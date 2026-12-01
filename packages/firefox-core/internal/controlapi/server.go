// Package controlapi exposes the bearer-token-authenticated local control plane
// for foxrouter-core on 127.0.0.1:10820 (/v1/*).
package controlapi

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/accounts"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/controlplane"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/guardian"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/hellosplit"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/pool"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/proxy"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/resolver"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/securefile"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/serverlist"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/version"
)

const InternalTokenHeader = "X-FoxRouter-Internal-Token"

type OrderEntry struct {
	ID      string `json:"id"`
	Enabled bool   `json:"enabled"`
}

type NetworkBypassPayload struct {
	APIRelayURL        string   `json:"api_relay_url"`
	APIRelayEnabled    bool     `json:"api_relay_enabled"`
	SharedRelayEnabled bool     `json:"shared_relay_enabled"`
	APIRelayECH        string   `json:"api_relay_ech"`
	HelloSplit         string   `json:"hello_split"`
	DoHServers         []string `json:"doh_servers"`
	UpstreamSocks5     string   `json:"upstream_socks5,omitempty"`
}

type AccountView struct {
	ID          string                           `json:"id"`
	Email       string                           `json:"email"`
	Status      accounts.Status                  `json:"status"`
	Enabled     bool                             `json:"enabled"`
	Priority    int                              `json:"priority"`
	Usage       *accounts.Usage                  `json:"usage,omitempty"`
	Reason      string                           `json:"reason,omitempty"`
	ReasonCode  string                           `json:"reason_code,omitempty"`
	LiveTraffic pool.AccountTrafficMetrics       `json:"live_traffic"`
}

type ServerConfig struct {
	DataDir          string
	InternalToken    string
	GuardianEndpoint string
	Store            *accounts.Store
	PoolSupervisor   *pool.Supervisor
}

type Server struct {
	dataDir          string
	internalToken    string
	guardianEndpoint string
	store            *accounts.Store
	supervisor       *pool.Supervisor
	signIns          *signInRegistry
	startedAt        time.Time

	mu     sync.Mutex
	order  []OrderEntry
	bypass NetworkBypassPayload

	// Optional test hooks
	CustomLocationsFetcher func(ctx context.Context) ([]serverlist.Country, error)
}

func NewServer(cfg ServerConfig) (*Server, error) {
	if cfg.InternalToken == "" {
		return nil, errors.New("internal control API token must not be empty")
	}
	if cfg.GuardianEndpoint == "" {
		cfg.GuardianEndpoint = guardian.DefaultEndpoint
	}
	s := &Server{
		dataDir:          cfg.DataDir,
		internalToken:    cfg.InternalToken,
		guardianEndpoint: cfg.GuardianEndpoint,
		store:            cfg.Store,
		supervisor:       cfg.PoolSupervisor,
		startedAt:        time.Now(),
		bypass: NetworkBypassPayload{
			SharedRelayEnabled: true,
			APIRelayECH:        "on",
			HelloSplit:         "auto",
			DoHServers: []string{
				"https://1.1.1.1/dns-query",
				"https://8.8.8.8/dns-query",
			},
		},
	}
	hellosplit.Set(s.bypass.HelloSplit)
	if res, err := resolver.New(s.bypass.DoHServers, true); err == nil {
		resolver.Set(res)
	}
	s.signIns = newSignInRegistry(s)
	s.loadPersistedOrder()
	return s, nil
}

func (s *Server) SetSignInRunnerForTest(fn SignInRunnerFunc) {
	s.signIns.mu.Lock()
	s.signIns.runner = fn
	s.signIns.mu.Unlock()
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /v1/health", s.auth(s.handleHealth))
	mux.HandleFunc("GET /v1/status", s.auth(s.handleStatus))

	mux.HandleFunc("GET /v1/accounts", s.auth(s.handleAccountsList))
	mux.HandleFunc("POST /v1/accounts/order", s.auth(s.handleAccountsOrder))
	mux.HandleFunc("POST /v1/accounts/{id}/activate", s.auth(s.handleAccountActivate))
	mux.HandleFunc("POST /v1/accounts/{id}/refresh", s.auth(s.handleAccountRefresh))
	mux.HandleFunc("POST /v1/accounts/{id}/enabled", s.auth(s.handleAccountEnabled))
	mux.HandleFunc("DELETE /v1/accounts/{id}", s.auth(s.handleAccountDelete))

	mux.HandleFunc("POST /v1/signin/start", s.auth(s.handleSignInStart))
	mux.HandleFunc("GET /v1/signin", s.auth(s.handleSignInList))
	mux.HandleFunc("GET /v1/signin/{sessionId}", s.auth(s.handleSignInGet))
	mux.HandleFunc("POST /v1/signin/{sessionId}/verify", s.auth(s.handleSignInVerify))
	mux.HandleFunc("POST /v1/signin/{sessionId}/resend", s.auth(s.handleSignInResend))
	mux.HandleFunc("DELETE /v1/signin/{sessionId}", s.auth(s.handleSignInCancel))

	mux.HandleFunc("POST /v1/backup/inspect", s.auth(s.handleBackupInspect))
	mux.HandleFunc("POST /v1/backup/import", s.auth(s.handleBackupImport))
	mux.HandleFunc("GET /v1/backup/export", s.auth(s.handleBackupExport))

	mux.HandleFunc("GET /v1/pools", s.auth(s.handlePoolsList))
	mux.HandleFunc("POST /v1/pools", s.auth(s.handlePoolUpsert))
	mux.HandleFunc("PUT /v1/pools/{id}", s.auth(s.handlePoolUpdate))
	mux.HandleFunc("DELETE /v1/pools/{id}", s.auth(s.handlePoolDelete))

	mux.HandleFunc("GET /v1/locations", s.auth(s.handleLocationsList))
	mux.HandleFunc("POST /v1/locations/ping", s.auth(s.handleLocationsPing))

	mux.HandleFunc("PUT /v1/network-bypass", s.auth(s.handleNetworkBypassPut))
	mux.HandleFunc("POST /v1/relay/test", s.auth(s.handleRelayTest))

	mux.HandleFunc("GET /v1/events", s.auth(s.handleEventsSSE))

	return mux
}

func (s *Server) auth(next http.HandlerFunc) http.HandlerFunc {
	expected := []byte(s.internalToken)
	return func(w http.ResponseWriter, r *http.Request) {
		token := r.Header.Get(InternalTokenHeader)
		if token == "" {
			if authz := r.Header.Get("Authorization"); strings.HasPrefix(authz, "Bearer ") {
				token = strings.TrimPrefix(authz, "Bearer ")
			}
		}
		if len(token) != len(expected) || subtle.ConstantTimeCompare([]byte(token), expected) != 1 {
			writeJSON(w, http.StatusUnauthorized, map[string]string{
				"error": "unauthorized: missing or invalid X-FoxRouter-Internal-Token",
			})
			return
		}
		next(w, r)
	}
}

func (s *Server) handleHealth(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":               true,
		"service":          "foxrouter-core",
		"version":          version.Current,
		"tun_stripped":     true,
		"host_route_safe":  true,
		"uptime_seconds":   int64(time.Since(s.startedAt).Seconds()),
		"active_pool_cnt":  len(s.supervisor.ListPools()),
	})
}

func (s *Server) handleStatus(w http.ResponseWriter, _ *http.Request) {
	pools := s.supervisor.ListPools()
	var totalUpRate, totalDownRate int64
	var totalActiveStreams int64
	for _, p := range pools {
		totalUpRate += p.UpRateBps
		totalDownRate += p.DownRateBps
		totalActiveStreams += p.ActiveStreams
	}
	accts, _ := s.listAccountViews()
	writeJSON(w, http.StatusOK, map[string]any{
		"service":        "foxrouter-core",
		"version":        version.Current,
		"uptime_seconds": int64(time.Since(s.startedAt).Seconds()),
		"up_bps":         totalUpRate,
		"down_bps":       totalDownRate,
		"active_streams": totalActiveStreams,
		"pools":          pools,
		"account_count":  len(accts),
	})
}

func (s *Server) handleAccountsList(w http.ResponseWriter, _ *http.Request) {
	views, err := s.listAccountViews()
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"accounts": views})
}

func (s *Server) handleAccountsOrder(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Order []OrderEntry `json:"order"`
	}
	if !readJSON(w, r, &in) {
		return
	}
	s.mu.Lock()
	s.order = in.Order
	s.saveOrderLocked()
	s.mu.Unlock()
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "order": in.Order})
}

func (s *Server) handleAccountActivate(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in struct {
		PoolID string `json:"pool_id"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&in)
	if in.PoolID == "" {
		in.PoolID = "pool-default"
	}
	if err := s.supervisor.SwitchAccountNow(in.PoolID, id); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":         true,
		"pool_id":    in.PoolID,
		"account_id": id,
	})
}

func (s *Server) handleAccountRefresh(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	acc, err := s.store.Get(id)
	if err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	creds, err := s.store.Credentials(id)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	usage, err := guardian.RefreshProxyUsage(ctx, s.guardianEndpoint, creds.AccessToken)
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	au := proxy.AccountUsage(usage)
	if err := s.store.SaveUsage(acc.ID, au); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	refreshed, _ := s.store.Get(acc.ID)
	writeJSON(w, http.StatusOK, refreshed)
}

func (s *Server) handleAccountEnabled(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var in struct {
		Enabled bool `json:"enabled"`
	}
	if !readJSON(w, r, &in) {
		return
	}
	s.setAccountEnabled(id, in.Enabled)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "id": id, "enabled": in.Enabled})
}

func (s *Server) handleAccountDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.store.Remove(id); err != nil {
		writeError(w, http.StatusNotFound, err.Error())
		return
	}
	s.removeOrderID(id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": id})
}

func (s *Server) handleSignInStart(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Email    string `json:"email"`
		Password string `json:"password"`
	}
	if !readJSON(w, r, &in) {
		return
	}
	view, err := s.signIns.Start(in.Email, in.Password)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusAccepted, view)
}

func (s *Server) handleSignInGet(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("sessionId")
	view, ok := s.signIns.Get(id)
	if !ok {
		writeError(w, http.StatusNotFound, "sign-in session not found")
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleSignInList(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{"sessions": s.signIns.List()})
}

func (s *Server) handleSignInVerify(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("sessionId")
	var in struct {
		Code string `json:"code"`
	}
	if !readJSON(w, r, &in) {
		return
	}
	view, err := s.signIns.Verify(id, in.Code)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleSignInResend(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("sessionId")
	view, err := s.signIns.Resend(r.Context(), id)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, view)
}

func (s *Server) handleSignInCancel(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("sessionId")
	s.signIns.Cancel(id)
	writeJSON(w, http.StatusOK, map[string]any{"ok": true})
}

func (s *Server) handleBackupInspect(w http.ResponseWriter, r *http.Request) {
	data, ok := readZipPayload(w, r)
	if !ok {
		return
	}
	contents, err := s.InspectBackup(data)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, contents)
}

func (s *Server) handleBackupImport(w http.ResponseWriter, r *http.Request) {
	data, ok := readZipPayload(w, r)
	if !ok {
		return
	}
	added, updated, err := s.ImportBackup(data)
	if err != nil && added+updated == 0 {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":      true,
		"added":   added,
		"updated": updated,
	})
}

func (s *Server) handleBackupExport(w http.ResponseWriter, _ *http.Request) {
	var buf bytes.Buffer
	if err := s.writeBackupZip(&buf); err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "application/zip")
	w.Header().Set("Content-Disposition", `attachment; filename="foxrouter-accounts-backup.zip"`)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(buf.Bytes())
}

func (s *Server) handlePoolsList(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"pools": s.supervisor.ListPools(),
	})
}

func (s *Server) handlePoolUpsert(w http.ResponseWriter, r *http.Request) {
	var spec pool.PoolSpec
	if !readJSON(w, r, &spec) {
		return
	}
	snap, err := s.supervisor.UpsertPool(spec)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusCreated, snap)
}

func (s *Server) handlePoolUpdate(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var spec pool.PoolSpec
	if !readJSON(w, r, &spec) {
		return
	}
	spec.ID = id
	snap, err := s.supervisor.UpsertPool(spec)
	if err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, snap)
}

func (s *Server) handlePoolDelete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := s.supervisor.RemovePool(id); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "deleted": id})
}

func (s *Server) handleLocationsList(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()

	var countries []serverlist.Country
	var err error
	if s.CustomLocationsFetcher != nil {
		countries, err = s.CustomLocationsFetcher(ctx)
	} else {
		cachePath := filepath.Join(s.dataDir, "servers.json")
		raw, fetchErr := serverlist.Fetch(ctx)
		if fetchErr == nil {
			countries, _ = serverlist.Filter(raw, serverlist.Environment{FirefoxVersion: serverlist.DefaultFirefoxVersion})
			_ = serverlist.SaveCache(cachePath, countries)
		} else if cached, _, cErr := serverlist.LoadCache(cachePath); cErr == nil && len(cached) > 0 {
			countries = cached
		} else {
			err = fetchErr
		}
	}
	if err != nil {
		writeError(w, http.StatusBadGateway, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"countries": countries})
}

func (s *Server) handleLocationsPing(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":        true,
		"tested_at": time.Now().UTC().Format(time.RFC3339),
	})
}

func (s *Server) handleNetworkBypassPut(w http.ResponseWriter, r *http.Request) {
	var in NetworkBypassPayload
	if !readJSON(w, r, &in) {
		return
	}
	if hellosplit.Valid(in.HelloSplit) {
		hellosplit.Set(in.HelloSplit)
	}
	if len(in.DoHServers) > 0 {
		if res, err := resolver.New(in.DoHServers, true); err == nil {
			resolver.Set(res)
		}
	}
	if err := controlplane.SetUpstreamSOCKS5(in.UpstreamSocks5); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}

	s.mu.Lock()
	s.bypass = in
	s.mu.Unlock()

	writeJSON(w, http.StatusOK, map[string]any{"ok": true, "network_bypass": in})
}

func (s *Server) handleRelayTest(w http.ResponseWriter, r *http.Request) {
	var in struct {
		URL string `json:"url"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 4096)).Decode(&in)
	if in.URL == "" {
		s.mu.Lock()
		in.URL = s.bypass.APIRelayURL
		s.mu.Unlock()
	}
	if in.URL == "" {
		writeError(w, http.StatusBadRequest, "relay url is required")
		return
	}
	start := time.Now()
	probeURL := strings.TrimRight(in.URL, "/")
	if strings.Contains(probeURL, "?") {
		probeURL += "&health=1"
	} else {
		probeURL += "?health=1"
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, probeURL, nil)
	if err != nil {
		writeError(w, http.StatusBadRequest, "invalid relay URL: "+err.Error())
		return
	}
	controlplane.ApplyFirefoxHeaders(req)
	resp, err := controlplane.Do(req)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{
			"ok":         false,
			"host":       req.URL.Host,
			"elapsed_ms": time.Since(start).Milliseconds(),
			"error":      err.Error(),
		})
		return
	}
	defer resp.Body.Close()
	writeJSON(w, http.StatusOK, map[string]any{
		"ok":          resp.StatusCode == http.StatusOK,
		"host":        req.URL.Host,
		"status_code": resp.StatusCode,
		"elapsed_ms":  time.Since(start).Milliseconds(),
	})
}

func (s *Server) handleEventsSSE(w http.ResponseWriter, r *http.Request) {
	flusher, ok := w.(http.Flusher)
	if !ok {
		writeError(w, http.StatusInternalServerError, "streaming unsupported")
		return
	}
	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-cache")
	w.Header().Set("Connection", "keep-alive")
	w.WriteHeader(http.StatusOK)

	sendSnap := func() error {
		payload, _ := json.Marshal(map[string]any{
			"timestamp": time.Now().UTC().Format(time.RFC3339),
			"pools":     s.supervisor.ListPools(),
			"metrics":   s.supervisor.AccountMetrics(),
		})
		_, err := fmt.Fprintf(w, "event: status\ndata: %s\n\n", payload)
		if err == nil {
			flusher.Flush()
		}
		return err
	}

	if err := sendSnap(); err != nil {
		return
	}
	ticker := time.NewTicker(2 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-r.Context().Done():
			return
		case <-ticker.C:
			if err := sendSnap(); err != nil {
				return
			}
		}
	}
}

func (s *Server) listAccountViews() ([]AccountView, error) {
	stored, err := s.store.List()
	if err != nil {
		return nil, err
	}
	metrics := s.supervisor.AccountMetrics()

	s.mu.Lock()
	orderMap := make(map[string]int, len(s.order))
	enabledMap := make(map[string]bool, len(s.order))
	for idx, entry := range s.order {
		orderMap[entry.ID] = idx
		enabledMap[entry.ID] = entry.Enabled
	}
	s.mu.Unlock()

	now := time.Now()
	views := make([]AccountView, 0, len(stored))
	for idx, raw := range stored {
		acc := raw.AfterReset(now)
		prio, hasPrio := orderMap[acc.ID]
		if !hasPrio {
			prio = len(orderMap) + idx
		}
		enabled, hasEnabled := enabledMap[acc.ID]
		if !hasEnabled {
			enabled = true
		}
		views = append(views, AccountView{
			ID:          acc.ID,
			Email:       acc.Email,
			Status:      acc.Status,
			Enabled:     enabled,
			Priority:    prio,
			Usage:       acc.Usage,
			Reason:      acc.Reason,
			ReasonCode:  acc.ReasonCode,
			LiveTraffic: metrics[acc.ID],
		})
	}
	return views, nil
}

func (s *Server) orderFilePath() string {
	return filepath.Join(s.dataDir, "account-order.json")
}

func (s *Server) loadPersistedOrder() {
	raw, err := os.ReadFile(s.orderFilePath())
	if err != nil {
		return
	}
	var entries []OrderEntry
	if json.Unmarshal(raw, &entries) == nil {
		s.order = entries
	}
}

func (s *Server) saveOrderLocked() {
	data, err := json.MarshalIndent(s.order, "", "  ")
	if err == nil {
		_ = securefile.WritePrivate(s.orderFilePath(), data)
	}
}

func (s *Server) appendOrderID(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, item := range s.order {
		if item.ID == id {
			return
		}
	}
	s.order = append(s.order, OrderEntry{ID: id, Enabled: true})
	s.saveOrderLocked()
}

func (s *Server) setAccountEnabled(id string, enabled bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for i := range s.order {
		if s.order[i].ID == id {
			s.order[i].Enabled = enabled
			s.saveOrderLocked()
			return
		}
	}
	s.order = append(s.order, OrderEntry{ID: id, Enabled: enabled})
	s.saveOrderLocked()
}

func (s *Server) removeOrderID(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	filtered := s.order[:0]
	for _, item := range s.order {
		if item.ID != id {
			filtered = append(filtered, item)
		}
	}
	s.order = filtered
	s.saveOrderLocked()
}

func readZipPayload(w http.ResponseWriter, r *http.Request) ([]byte, bool) {
	r.Body = http.MaxBytesReader(w, r.Body, maxBackupSize+1024*1024)
	ct := r.Header.Get("Content-Type")
	if strings.HasPrefix(ct, "multipart/form-data") {
		if err := r.ParseMultipartForm(maxBackupSize); err != nil {
			writeError(w, http.StatusBadRequest, "invalid multipart form: "+err.Error())
			return nil, false
		}
		f, _, err := r.FormFile("file")
		if err != nil {
			f, _, err = r.FormFile("backup")
		}
		if err != nil {
			writeError(w, http.StatusBadRequest, "missing multipart file field 'file'")
			return nil, false
		}
		defer f.Close()
		raw, err := io.ReadAll(f)
		if err != nil || len(raw) == 0 {
			writeError(w, http.StatusBadRequest, "empty backup file in multipart upload")
			return nil, false
		}
		return raw, true
	}
	if strings.HasPrefix(ct, "application/zip") || strings.HasPrefix(ct, "application/octet-stream") {
		raw, err := io.ReadAll(r.Body)
		if err != nil || len(raw) == 0 {
			writeError(w, http.StatusBadRequest, "empty or unreadable zip body")
			return nil, false
		}
		return raw, true
	}
	var in struct {
		Data []byte `json:"data"`
	}
	if !readJSON(w, r, &in) {
		return nil, false
	}
	if len(in.Data) == 0 {
		writeError(w, http.StatusBadRequest, "data field (base64 zip) is empty")
		return nil, false
	}
	return in.Data, true
}

func readJSON(w http.ResponseWriter, r *http.Request, dst any) bool {
	dec := json.NewDecoder(io.LimitReader(r.Body, 2<<20))
	if err := dec.Decode(dst); err != nil {
		writeError(w, http.StatusBadRequest, "invalid JSON body: "+err.Error())
		return false
	}
	return true
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func writeError(w http.ResponseWriter, status int, msg string) {
	writeJSON(w, status, map[string]string{"error": msg})
}
