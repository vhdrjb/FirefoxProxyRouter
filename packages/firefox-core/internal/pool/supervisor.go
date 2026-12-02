// Package pool manages 1..N isolated loopback SOCKS5/HTTP proxy listeners
// (e.g. 127.0.0.1:10810, 10811, ...), each backed by multiplexed Mozilla
// Fastly sessions, RFC 1929 authentication, zero-drop SwitchAccountNow token
// swaps, and lock-free atomic byte counters per pool and per Firefox account.
package pool

import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/url"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/accounts"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/guardian"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/logx"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/proxy"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/serverlist"
)

var (
	ErrNonLoopbackRejected = errors.New("proxy pool listen host must be 127.0.0.1 for VPS host route isolation")
	ErrPoolNotFound        = errors.New("proxy pool not found")
	ErrPoolAlreadyExists   = errors.New("proxy pool already exists")
	ErrCannotRemoveDefault = errors.New("cannot remove the default proxy pool")
)

// AllowedTCPPorts lists TCP destination ports Mozilla's Fastly proxy accepts.
var AllowedTCPPorts = map[uint16]bool{
	80:   true,
	443:  true,
	8080: true,
	8443: true,
}

// TCPPortAllowed reports whether Mozilla's Fastly proxy carries TCP to port.
func TCPPortAllowed(port string) bool {
	p, err := strconv.ParseUint(port, 10, 16)
	if err != nil {
		return false
	}
	return AllowedTCPPorts[uint16(p)]
}

// PoolSpec defines the configuration of one isolated local SOCKS5/HTTP pool.
type PoolSpec struct {
	ID            string   `json:"id"`
	Name          string   `json:"name"`
	ListenHost    string   `json:"listen_host"`
	ListenPort    int      `json:"listen_port"`
	Username      string   `json:"username"`
	Password      string   `json:"password,omitempty"`
	CountryPin    string   `json:"country_pin"`
	ServerPin     string   `json:"server_pin"`
	Transport     string   `json:"transport"`
	Sessions      int      `json:"sessions"`
	AccountIDs    []string `json:"account_ids,omitempty"`
	ThresholdPct  float64  `json:"threshold_pct"`
	IsDefault     bool     `json:"is_default"`
	CustomProxyTo *url.URL `json:"-"` // Optional override for deterministic unit tests
}

// AccountTrafficMetrics holds lock-free atomic byte counters per Firefox account.
type AccountTrafficMetrics struct {
	UpBytes       uint64 `json:"up_bytes"`
	DownBytes     uint64 `json:"down_bytes"`
	OpenedStreams uint64 `json:"opened_streams"`
}

// PoolSnapshot is the JSON-serializable runtime view of a pool.
type PoolSnapshot struct {
	ID               string  `json:"id"`
	Name             string  `json:"name"`
	ListenAddr       string  `json:"listen_addr"`
	CountryPin       string  `json:"country_pin"`
	Transport        string  `json:"transport"`
	Status           string  `json:"status"`
	ActiveAccountID  string  `json:"active_account_id,omitempty"`
	SelectedServer   string  `json:"selected_server,omitempty"`
	SelectedCountry  string  `json:"selected_country,omitempty"`
	UpBytes          uint64  `json:"up_bytes"`
	DownBytes        uint64  `json:"down_bytes"`
	UpRateBps        int64   `json:"up_rate_bps"`
	DownRateBps      int64   `json:"down_rate_bps"`
	ActiveStreams    int64   `json:"active_streams"`
	RefusedPortCount uint64  `json:"refused_port_count"`
	ThresholdPct     float64 `json:"threshold_pct"`
	IsDefault        bool    `json:"is_default"`
	LastError        string  `json:"last_error,omitempty"`
}

type accountCounter struct {
	up      atomic.Uint64
	down    atomic.Uint64
	streams atomic.Uint64
}

// UpstreamDialer abstracts opening a tunnel so unit tests can verify zero-drop
// hot-swapping against a local mock HTTP/2 CONNECT server without hitting Mozilla.
type UpstreamDialer interface {
	OpenTunnel(authority string) (net.Conn, error)
	SwitchAccountNow() error
	ActiveAccountID() string
	Transport() string
	SelectedCandidate() proxy.Candidate
	Close() error
}

type managedPool struct {
	spec       PoolSpec
	ln         net.Listener
	routed     *proxy.RoutedOpener
	socks      *proxy.SOCKSServer
	notices    *proxy.Notices
	conns      *proxy.Connections
	supervisor *Supervisor

	wakeMu              sync.Mutex
	controller          UpstreamDialer
	lastErr             string
	activeAccountID     string
	activeAccountLoaded bool

	upBytes          atomic.Uint64
	downBytes        atomic.Uint64
	activeStreams    atomic.Int64
	refusedPortCount atomic.Uint64

	closed atomic.Bool
}

// Supervisor orchestrates 1..N isolated loopback SOCKS5/HTTP pools and tracks
// per-account and per-pool metrics.
type Supervisor struct {
	dataDir          string
	guardianEndpoint string
	store            *accounts.Store

	mu           sync.RWMutex
	pools        map[string]*managedPool
	acctCounters map[string]*accountCounter

	// CustomUpstreamBuilder is optional; when nil, real Guardian + Fastly Controller is built on wake.
	CustomUpstreamBuilder func(ctx context.Context, p *managedPool) (UpstreamDialer, error)
}

func NewSupervisor(dataDir, guardianEndpoint string, store *accounts.Store) *Supervisor {
	if guardianEndpoint == "" {
		guardianEndpoint = guardian.DefaultEndpoint
	}
	return &Supervisor{
		dataDir:          dataDir,
		guardianEndpoint: guardianEndpoint,
		store:            store,
		pools:            make(map[string]*managedPool),
		acctCounters:     make(map[string]*accountCounter),
	}
}

func (s *Supervisor) counterForAccount(accountID string) *accountCounter {
	s.mu.Lock()
	defer s.mu.Unlock()
	c, ok := s.acctCounters[accountID]
	if !ok {
		c = &accountCounter{}
		s.acctCounters[accountID] = c
	}
	return c
}

func (s *Supervisor) AccountMetrics() map[string]AccountTrafficMetrics {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := make(map[string]AccountTrafficMetrics, len(s.acctCounters))
	for id, c := range s.acctCounters {
		out[id] = AccountTrafficMetrics{
			UpBytes:       c.up.Load(),
			DownBytes:     c.down.Load(),
			OpenedStreams: c.streams.Load(),
		}
	}
	return out
}

// UpsertPool creates or replaces a loopback SOCKS5/HTTP listener pool.
func (s *Supervisor) UpsertPool(spec PoolSpec) (PoolSnapshot, error) {
	if spec.ListenHost == "" {
		spec.ListenHost = "127.0.0.1"
	}
	if spec.ListenHost != "127.0.0.1" {
		return PoolSnapshot{}, ErrNonLoopbackRejected
	}
	if spec.ID == "" {
		return PoolSnapshot{}, errors.New("pool id is required")
	}
	if spec.ListenPort < 0 || spec.ListenPort > 65535 {
		return PoolSnapshot{}, errors.New("invalid listen_port")
	}
	if spec.Transport == "" {
		spec.Transport = "h2"
	}
	if spec.Sessions < 1 {
		spec.Sessions = 1
	}
	if spec.ThresholdPct <= 0 || spec.ThresholdPct > 99 {
		spec.ThresholdPct = 94
	}

	s.mu.Lock()
	if old, exists := s.pools[spec.ID]; exists {
		delete(s.pools, spec.ID)
		s.mu.Unlock()
		_ = old.close()
		s.mu.Lock()
	}
	s.mu.Unlock()

	listenAddr := net.JoinHostPort(spec.ListenHost, strconv.Itoa(spec.ListenPort))
	ln, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return PoolSnapshot{}, fmt.Errorf("binding loopback pool %s (%s): %w", spec.ID, listenAddr, err)
	}
	if tcpAddr, ok := ln.Addr().(*net.TCPAddr); ok {
		spec.ListenPort = tcpAddr.Port
	}

	mp := &managedPool{
		spec:       spec,
		ln:         ln,
		notices:    &proxy.Notices{},
		conns:      &proxy.Connections{},
		supervisor: s,
	}

	opener := &poolTunnelOpener{pool: mp}
	mp.routed = proxy.NewRoutedOpener(opener)
	mp.socks = proxy.NewSOCKSServer(mp.routed, 10*time.Second, 0, 512)
	if spec.Username != "" && spec.Password != "" {
		mp.socks.Auth = proxy.SOCKSCredentials(spec.Username, spec.Password)
	}
	mp.socks.Notices = mp.notices
	mp.socks.Conns = mp.conns
	mp.socks.Transport = mp.currentTransport
	mp.socks.Allow = func(_, port string) bool {
		if !TCPPortAllowed(port) {
			mp.refusedPortCount.Add(1)
			return false
		}
		return true
	}
	mp.socks.AllowUDP = func(_, port string) bool {
		if !proxy.UDPPortAllowed(port) {
			mp.refusedPortCount.Add(1)
			return false
		}
		return true
	}

	go proxy.ServeSOCKS(ln, mp.socks)

	s.mu.Lock()
	s.pools[spec.ID] = mp
	s.mu.Unlock()

	logx.Info("pool started id=%s listen=%s transport=%s country=%q", spec.ID, ln.Addr().String(), spec.Transport, spec.CountryPin)
	return mp.snapshot(), nil
}

func (s *Supervisor) RemovePool(id string) error {
	s.mu.Lock()
	mp, ok := s.pools[id]
	if !ok {
		s.mu.Unlock()
		return ErrPoolNotFound
	}
	if mp.spec.IsDefault {
		s.mu.Unlock()
		return ErrCannotRemoveDefault
	}
	delete(s.pools, id)
	s.mu.Unlock()
	return mp.close()
}

func (s *Supervisor) ListPools() []PoolSnapshot {
	s.mu.RLock()
	list := make([]*managedPool, 0, len(s.pools))
	for _, mp := range s.pools {
		list = append(list, mp)
	}
	s.mu.RUnlock()

	out := make([]PoolSnapshot, 0, len(list))
	for _, mp := range list {
		out = append(out, mp.snapshot())
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].IsDefault != out[j].IsDefault {
			return out[i].IsDefault
		}
		return out[i].ListenAddr < out[j].ListenAddr
	})
	return out
}

// SwitchAccountNow hot-swaps the active Firefox account on poolID without dropping open streams.
func (s *Supervisor) SwitchAccountNow(poolID, targetAccountID string) error {
	s.mu.RLock()
	mp, ok := s.pools[poolID]
	s.mu.RUnlock()
	if !ok {
		return ErrPoolNotFound
	}
	return mp.switchAccount(targetAccountID)
}

func (s *Supervisor) Shutdown() {
	s.mu.Lock()
	pools := make([]*managedPool, 0, len(s.pools))
	for _, mp := range s.pools {
		pools = append(pools, mp)
	}
	s.pools = make(map[string]*managedPool)
	s.mu.Unlock()

	for _, mp := range pools {
		_ = mp.close()
	}
}

func (mp *managedPool) close() error {
	if !mp.closed.CompareAndSwap(false, true) {
		return nil
	}
	_ = mp.ln.Close()
	if mp.routed != nil {
		mp.routed.Close()
	}
	mp.wakeMu.Lock()
	ctrl := mp.controller
	mp.controller = nil
	mp.wakeMu.Unlock()
	if ctrl != nil {
		_ = ctrl.Close()
	}
	return nil
}

func (mp *managedPool) currentTransport() string {
	mp.wakeMu.Lock()
	ctrl := mp.controller
	mp.wakeMu.Unlock()
	if ctrl != nil {
		return ctrl.Transport()
	}
	return mp.spec.Transport
}

func (mp *managedPool) ensureUpstream(ctx context.Context) (UpstreamDialer, error) {
	mp.wakeMu.Lock()
	defer mp.wakeMu.Unlock()
	if mp.closed.Load() {
		return nil, net.ErrClosed
	}
	if mp.controller != nil {
		return mp.controller, nil
	}

	var dialer UpstreamDialer
	var err error
	if mp.supervisor.CustomUpstreamBuilder != nil {
		dialer, err = mp.supervisor.CustomUpstreamBuilder(ctx, mp)
	} else {
		dialer, err = mp.buildGuardianController(ctx)
	}
	if err != nil {
		mp.lastErr = err.Error()
		return nil, err
	}
	mp.lastErr = ""
	mp.controller = dialer
	return dialer, nil
}

func (mp *managedPool) switchAccount(targetAccountID string) error {
	mp.wakeMu.Lock()
	ctrl := mp.controller
	mp.wakeMu.Unlock()

	if rc, ok := ctrl.(*realControllerAdapter); ok && targetAccountID != "" {
		if err := rc.mgr.Activate(targetAccountID); err != nil {
			return err
		}
	}
	if ctrl == nil {
		// Pool is still sleeping; persist and cache the selection so status
		// snapshots do not report an empty active account on every poll.
		if targetAccountID == "" {
			return nil
		}
		mgr, err := mp.loadAccountManager()
		if err != nil {
			return err
		}
		if err := mgr.Activate(targetAccountID); err != nil {
			return err
		}
		mp.cacheActiveAccount(targetAccountID)
		return nil
	}
	if err := ctrl.SwitchAccountNow(); err != nil {
		return err
	}
	if targetAccountID != "" {
		mp.cacheActiveAccount(targetAccountID)
	}
	return nil
}

func (mp *managedPool) cacheActiveAccount(accountID string) {
	mp.wakeMu.Lock()
	mp.activeAccountID = accountID
	mp.activeAccountLoaded = true
	mp.wakeMu.Unlock()
}

func (mp *managedPool) currentActiveAccountID(ctrl UpstreamDialer) string {
	if ctrl != nil {
		accountID := ctrl.ActiveAccountID()
		mp.cacheActiveAccount(accountID)
		return accountID
	}

	mp.wakeMu.Lock()
	defer mp.wakeMu.Unlock()
	if mp.activeAccountLoaded {
		return mp.activeAccountID
	}

	mgr, err := mp.loadAccountManager()
	if err != nil {
		return ""
	}
	if active, ok := mgr.Active(); ok {
		mp.activeAccountID = active.ID
	}
	mp.activeAccountLoaded = true
	return mp.activeAccountID
}

func (mp *managedPool) loadAccountManager() (*accounts.Manager, error) {
	order := mp.spec.AccountIDs
	if len(order) == 0 {
		stored, err := mp.supervisor.store.List()
		if err != nil {
			return nil, err
		}
		for _, a := range stored {
			order = append(order, a.ID)
		}
	}
	stateFile := filepath.Join(mp.supervisor.dataDir, fmt.Sprintf("pool-%s-state.json", mp.spec.ID))
	return accounts.NewManager(
		mp.supervisor.store,
		order,
		accounts.Policy{ThresholdPercent: mp.spec.ThresholdPct},
		stateFile,
	)
}

type realControllerAdapter struct {
	ctrl *proxy.Controller
	mgr  *accounts.Manager
	cand proxy.Candidate
}

func (r *realControllerAdapter) OpenTunnel(authority string) (net.Conn, error) {
	return r.ctrl.OpenTunnel(authority)
}
func (r *realControllerAdapter) SwitchAccountNow() error { return r.ctrl.SwitchAccountNow() }
func (r *realControllerAdapter) ActiveAccountID() string {
	if acc, ok := r.mgr.Active(); ok {
		return acc.ID
	}
	return ""
}
func (r *realControllerAdapter) Transport() string                  { return r.ctrl.Transport() }
func (r *realControllerAdapter) SelectedCandidate() proxy.Candidate { return r.cand }
func (r *realControllerAdapter) Close() error                       { return r.ctrl.Close() }

func fetchCountriesWithFallbackCache(ctx context.Context, cachePath string) ([]serverlist.Country, error) {
	countries, err := serverlist.Fetch(ctx)
	if err == nil {
		filtered, _ := serverlist.Filter(countries, serverlist.Environment{FirefoxVersion: serverlist.DefaultFirefoxVersion})
		_ = serverlist.SaveCache(cachePath, filtered)
		return filtered, nil
	}
	if cached, _, cErr := serverlist.LoadCache(cachePath); cErr == nil && len(cached) > 0 {
		return cached, nil
	}
	return nil, err
}

func (mp *managedPool) buildGuardianController(ctx context.Context) (UpstreamDialer, error) {
	mgr, err := mp.loadAccountManager()
	if err != nil {
		return nil, err
	}
	if mgr.Len() == 0 {
		return nil, errors.New("no Firefox accounts configured in store")
	}

	acctPool := proxy.NewAccountPool(mp.supervisor.store, mgr)
	auth, pass, err := acctPool.AcquirePass(ctx, mp.supervisor.guardianEndpoint)
	if err != nil {
		return nil, err
	}

	var proxyURL *url.URL
	var selected proxy.Candidate
	var locCandidates []proxy.Candidate

	if mp.spec.CustomProxyTo != nil {
		proxyURL = mp.spec.CustomProxyTo
		selected = proxy.Candidate{Addr: proxyURL.Host, CountryCode: strings.ToUpper(mp.spec.CountryPin)}
	} else {
		cachePath := filepath.Join(mp.supervisor.dataDir, "servers.json")
		countries, err := fetchCountriesWithFallbackCache(ctx, cachePath)
		if err != nil {
			return nil, fmt.Errorf("fetching Mozilla Fastly server list: %w", err)
		}
		selPath := filepath.Join(mp.supervisor.dataDir, fmt.Sprintf("selection-%s.json", mp.spec.ID))
		cand, _, err := proxy.ResolveWithStateAndCountry(mp.spec.ServerPin, mp.spec.CountryPin, countries, selPath, nil)
		if err != nil {
			return nil, err
		}
		u, err := proxy.NormalizeURL(cand.Addr)
		if err != nil {
			return nil, err
		}
		proxyURL = u
		selected = cand
		locCandidates = proxy.LocationCandidates(countries, mp.spec.CountryPin)
	}

	statusFile := filepath.Join(mp.supervisor.dataDir, fmt.Sprintf("status-%s.json", mp.spec.ID))
	ctrl, err := proxy.NewController(proxy.ControllerConfig{
		Guardian:       mp.supervisor.guardianEndpoint,
		ProxyURL:       proxyURL,
		Timeout:        20 * time.Second,
		Auth:           auth,
		Pass:           pass,
		Transports:     proxy.TransportOrder(mp.spec.Transport),
		Sessions:       mp.spec.Sessions,
		StatusFile:     statusFile,
		Accounts:       acctPool,
		ChosenLocation: mp.spec.CountryPin != "" && mp.spec.CountryPin != "fastest",
		Server:         selected,
		Location:       locCandidates,
		Failover:       proxy.NewServerFailover(filepath.Join(mp.supervisor.dataDir, fmt.Sprintf("selection-%s.json", mp.spec.ID))),
	})
	if err != nil {
		return nil, err
	}
	go ctrl.RunRenewalLoop()
	return &realControllerAdapter{
		ctrl: ctrl,
		mgr:  mgr,
		cand: selected,
	}, nil
}

func (mp *managedPool) snapshot() PoolSnapshot {
	mp.wakeMu.Lock()
	ctrl := mp.controller
	lastErr := mp.lastErr
	mp.wakeMu.Unlock()

	status := "sleeping"
	activeAcct := ""
	selServer := ""
	selCountry := mp.spec.CountryPin
	if ctrl != nil {
		status = "running"
		cand := ctrl.SelectedCandidate()
		selServer = cand.Addr
		if cand.CountryCode != "" {
			selCountry = cand.CountryCode
		}
	} else if lastErr != "" {
		status = "degraded"
	}
	activeAcct = mp.currentActiveAccountID(ctrl)

	var traffic proxy.Traffic
	if mp.routed != nil {
		traffic = mp.routed.Traffic()
	}

	return PoolSnapshot{
		ID:               mp.spec.ID,
		Name:             mp.spec.Name,
		ListenAddr:       mp.ln.Addr().String(),
		CountryPin:       mp.spec.CountryPin,
		Transport:        mp.currentTransport(),
		Status:           status,
		ActiveAccountID:  activeAcct,
		SelectedServer:   selServer,
		SelectedCountry:  selCountry,
		UpBytes:          mp.upBytes.Load(),
		DownBytes:        mp.downBytes.Load(),
		UpRateBps:        traffic.UpRate,
		DownRateBps:      traffic.DownRate,
		ActiveStreams:    mp.activeStreams.Load(),
		RefusedPortCount: mp.refusedPortCount.Load(),
		ThresholdPct:     mp.spec.ThresholdPct,
		IsDefault:        mp.spec.IsDefault,
		LastError:        lastErr,
	}
}

type poolTunnelOpener struct {
	pool *managedPool
}

func (o *poolTunnelOpener) OpenTunnel(authority string) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	ctrl, err := o.pool.ensureUpstream(ctx)
	if err != nil {
		return nil, err
	}
	acctID := ctrl.ActiveAccountID()
	rawConn, err := ctrl.OpenTunnel(authority)
	if err != nil {
		return nil, err
	}

	o.pool.activeStreams.Add(1)
	var acctCtr *accountCounter
	if acctID != "" {
		acctCtr = o.pool.supervisor.counterForAccount(acctID)
		acctCtr.streams.Add(1)
	}

	return &meteredConn{
		Conn:    rawConn,
		pool:    o.pool,
		acctCtr: acctCtr,
	}, nil
}

type meteredConn struct {
	net.Conn
	pool      *managedPool
	acctCtr   *accountCounter
	closeOnce sync.Once
}

func (m *meteredConn) Read(p []byte) (int, error) {
	n, err := m.Conn.Read(p)
	if n > 0 {
		un := uint64(n)
		m.pool.downBytes.Add(un)
		if m.acctCtr != nil {
			m.acctCtr.down.Add(un)
		}
	}
	return n, err
}

func (m *meteredConn) Write(p []byte) (int, error) {
	n, err := m.Conn.Write(p)
	if n > 0 {
		un := uint64(n)
		m.pool.upBytes.Add(un)
		if m.acctCtr != nil {
			m.acctCtr.up.Add(un)
		}
	}
	return n, err
}

func (m *meteredConn) CloseWrite() error {
	if cw, ok := m.Conn.(interface{ CloseWrite() error }); ok {
		return cw.CloseWrite()
	}
	return nil
}

func (m *meteredConn) Close() error {
	err := m.Conn.Close()
	m.closeOnce.Do(func() {
		m.pool.activeStreams.Add(-1)
	})
	return err
}
