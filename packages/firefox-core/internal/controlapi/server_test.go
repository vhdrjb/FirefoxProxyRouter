package controlapi

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/accounts"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/fxa"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/pool"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/serverlist"
)

func newTestControlServer(t *testing.T) (*Server, *accounts.Store, *httptest.Server) {
	t.Helper()
	dataDir := t.TempDir()
	store, err := accounts.OpenStore(dataDir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	sup := pool.NewSupervisor(dataDir, "", store)
	t.Cleanup(sup.Shutdown)

	srv, err := NewServer(ServerConfig{
		DataDir:        dataDir,
		InternalToken:  "super-secret-internal-token",
		Store:          store,
		PoolSupervisor: sup,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	srv.CustomLocationsFetcher = func(_ context.Context) ([]serverlist.Country, error) {
		return []serverlist.Country{
			{
				Name: "Netherlands",
				Code: "NL",
				Cities: []serverlist.City{
					{Name: "Amsterdam", Code: "ams", Servers: []serverlist.Server{{Hostname: "nl-ams-01.mozilla.test", Port: 443}}},
				},
			},
		}, nil
	}

	ts := httptest.NewServer(srv.Handler())
	t.Cleanup(ts.Close)
	return srv, store, ts
}

func authReq(t *testing.T, method, urlStr, token string, body io.Reader, contentType string) *http.Response {
	t.Helper()
	req, err := http.NewRequest(method, urlStr, body)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if token != "" {
		req.Header.Set("X-FoxRouter-Internal-Token", token)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do request %s %s: %v", method, urlStr, err)
	}
	return resp
}

func TestAuthGuardRejectsUnauthorizedRequests(t *testing.T) {
	_, _, ts := newTestControlServer(t)

	// Missing token -> 401
	resp1 := authReq(t, http.MethodGet, ts.URL+"/v1/status", "", nil, "")
	defer resp1.Body.Close()
	if resp1.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", resp1.StatusCode)
	}

	// Wrong token -> 401
	resp2 := authReq(t, http.MethodGet, ts.URL+"/v1/accounts", "wrong-token", nil, "")
	defer resp2.Body.Close()
	if resp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 with wrong token, got %d", resp2.StatusCode)
	}

	// Valid token -> 200 with tun_stripped=true
	resp3 := authReq(t, http.MethodGet, ts.URL+"/v1/health", "super-secret-internal-token", nil, "")
	defer resp3.Body.Close()
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with valid token, got %d", resp3.StatusCode)
	}
	var health map[string]any
	_ = json.NewDecoder(resp3.Body).Decode(&health)
	if health["tun_stripped"] != true || health["host_route_safe"] != true {
		t.Fatalf("expected tun_stripped=true & host_route_safe=true, got %+v", health)
	}
}

func TestBackupExportInspectAndImportRoundTrip(t *testing.T) {
	_, store1, ts1 := newTestControlServer(t)
	token := "super-secret-internal-token"

	now := time.Now().UTC()
	accA, _, err := store1.Add("alice@example.com", &fxa.SavedTokens{
		AccessToken:  "access-alice",
		RefreshToken: "refresh-alice",
		Scope:        "profile https://identity.mozilla.com/apps/vpn",
		ObtainedAt:   now,
		ExpiresIn:    3600,
	}, now)
	if err != nil {
		t.Fatalf("seed alice: %v", err)
	}
	_ = store1.SaveUsage(accA.ID, accounts.Usage{
		LimitBytes:     53687091200,
		RemainingBytes: 40000000000,
		ResetAt:        now.Add(14 * 24 * time.Hour),
		CheckedAt:      now,
	})

	_, _, err = store1.Add("bob@example.com", &fxa.SavedTokens{
		AccessToken:  "access-bob",
		RefreshToken: "refresh-bob",
		Scope:        "profile https://identity.mozilla.com/apps/vpn",
		ObtainedAt:   now,
		ExpiresIn:    3600,
	}, now)
	if err != nil {
		t.Fatalf("seed bob: %v", err)
	}

	// GET /v1/backup/export from server 1
	expResp := authReq(t, http.MethodGet, ts1.URL+"/v1/backup/export", token, nil, "")
	defer expResp.Body.Close()
	if expResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(expResp.Body)
		t.Fatalf("export failed (%d): %s", expResp.StatusCode, b)
	}
	zipBytes, err := io.ReadAll(expResp.Body)
	if err != nil || len(zipBytes) == 0 {
		t.Fatalf("expected non-empty zip archive, err=%v", err)
	}

	// Spin up fresh server 2 and inspect + import the .zip archive
	_, store2, ts2 := newTestControlServer(t)

	makeMultipart := func(fieldName string) (*bytes.Buffer, string) {
		var buf bytes.Buffer
		mw := multipart.NewWriter(&buf)
		fw, err := mw.CreateFormFile(fieldName, "foxrouter-accounts-backup.zip")
		if err != nil {
			t.Fatalf("create form file: %v", err)
		}
		_, _ = fw.Write(zipBytes)
		_ = mw.Close()
		return &buf, mw.FormDataContentType()
	}

	inspBody, inspCT := makeMultipart("file")
	inspResp := authReq(t, http.MethodPost, ts2.URL+"/v1/backup/inspect", token, inspBody, inspCT)
	defer inspResp.Body.Close()
	if inspResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(inspResp.Body)
		t.Fatalf("inspect failed (%d): %s", inspResp.StatusCode, b)
	}
	var inspected BackupContents
	if err := json.NewDecoder(inspResp.Body).Decode(&inspected); err != nil {
		t.Fatalf("decode inspect: %v", err)
	}
	if len(inspected.Accounts) != 2 {
		t.Fatalf("expected 2 accounts in backup inspect, got %d", len(inspected.Accounts))
	}

	impBody, impCT := makeMultipart("file")
	impResp := authReq(t, http.MethodPost, ts2.URL+"/v1/backup/import", token, impBody, impCT)
	defer impResp.Body.Close()
	if impResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(impResp.Body)
		t.Fatalf("import failed (%d): %s", impResp.StatusCode, b)
	}
	var imported struct {
		OK      bool `json:"ok"`
		Added   int  `json:"added"`
		Updated int  `json:"updated"`
	}
	if err := json.NewDecoder(impResp.Body).Decode(&imported); err != nil {
		t.Fatalf("decode import: %v", err)
	}
	if !imported.OK || imported.Added != 2 {
		t.Fatalf("expected 2 added accounts, got %+v", imported)
	}

	list2, err := store2.List()
	if err != nil || len(list2) != 2 {
		t.Fatalf("store2 expected 2 accounts, got %d (err=%v)", len(list2), err)
	}
}

func TestSignInStateMachinePoolsAndLocations(t *testing.T) {
	srv, _, ts := newTestControlServer(t)
	token := "super-secret-internal-token"

	// Mock interactive OTP sign-in flow
	srv.SetSignInRunnerForTest(func(_ context.Context, email, _ string, ask func(state, prompt, captcha, errText string) (string, error)) (string, error) {
		code, err := ask(StepEmailCode, "Enter 6-digit email verification code for "+email, "", "")
		if err != nil {
			return "", err
		}
		if code != "654321" {
			return "", io.ErrUnexpectedEOF
		}
		return "mock-account-id-99", nil
	})

	startResp := authReq(t, http.MethodPost, ts.URL+"/v1/signin/start", token, bytes.NewBufferString(`{"email":"otp@example.com","password":"pw123"}`), "application/json")
	defer startResp.Body.Close()
	if startResp.StatusCode != http.StatusAccepted && startResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(startResp.Body)
		t.Fatalf("POST /v1/signin/start failed (%d): %s", startResp.StatusCode, b)
	}
	var started SignInSessionView
	_ = json.NewDecoder(startResp.Body).Decode(&started)
	if started.SessionID == "" {
		t.Fatalf("expected non-empty sessionId")
	}

	// Poll until session reaches email_code prompt
	var current SignInSessionView
	for i := 0; i < 40; i++ {
		pollResp := authReq(t, http.MethodGet, ts.URL+"/v1/signin/"+started.SessionID, token, nil, "")
		_ = json.NewDecoder(pollResp.Body).Decode(&current)
		pollResp.Body.Close()
		if current.State == StepEmailCode {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if current.State != StepEmailCode {
		t.Fatalf("expected sign-in state %q, got %q", StepEmailCode, current.State)
	}

	// The pending session must be visible in GET /v1/signin so the Panel can
	// surface awaiting-OTP accounts even after the browser is refreshed.
	listResp := authReq(t, http.MethodGet, ts.URL+"/v1/signin", token, nil, "")
	if listResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(listResp.Body)
		listResp.Body.Close()
		t.Fatalf("GET /v1/signin failed (%d): %s", listResp.StatusCode, b)
	}
	var listBody struct {
		Sessions []SignInSessionView `json:"sessions"`
	}
	_ = json.NewDecoder(listResp.Body).Decode(&listBody)
	listResp.Body.Close()
	foundPending := false
	for _, s := range listBody.Sessions {
		if s.SessionID == started.SessionID && s.State == StepEmailCode {
			foundPending = true
		}
	}
	if !foundPending {
		t.Fatalf("expected GET /v1/signin to list pending session %s, got %+v", started.SessionID, listBody.Sessions)
	}

	// Request a fresh OTP code via POST /v1/signin/{sessionId}/resend
	resendResp := authReq(t, http.MethodPost, ts.URL+"/v1/signin/"+started.SessionID+"/resend", token, bytes.NewBufferString(`{}`), "application/json")
	if resendResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resendResp.Body)
		resendResp.Body.Close()
		t.Fatalf("POST /v1/signin/%s/resend failed (%d): %s", started.SessionID, resendResp.StatusCode, b)
	}
	var resent SignInSessionView
	_ = json.NewDecoder(resendResp.Body).Decode(&resent)
	resendResp.Body.Close()
	if resent.State != StepEmailCode {
		t.Fatalf("expected resend to keep state %q, got %+v", StepEmailCode, resent)
	}

	// Submit OTP code 654321
	verResp := authReq(t, http.MethodPost, ts.URL+"/v1/signin/"+started.SessionID+"/verify", token, bytes.NewBufferString(`{"code":"654321"}`), "application/json")
	verResp.Body.Close()

	for i := 0; i < 40; i++ {
		pollResp := authReq(t, http.MethodGet, ts.URL+"/v1/signin/"+started.SessionID, token, nil, "")
		_ = json.NewDecoder(pollResp.Body).Decode(&current)
		pollResp.Body.Close()
		if current.State == StepCompleted {
			break
		}
		time.Sleep(15 * time.Millisecond)
	}
	if current.State != StepCompleted || current.AccountID != "mock-account-id-99" {
		t.Fatalf("expected completed sign-in with mock-account-id-99, got %+v", current)
	}

	// Create loopback pool via REST API -> 201 Created
	poolBody := bytes.NewBufferString(`{"id":"pool-nl","name":"NL Exit","listen_host":"127.0.0.1","listen_port":0,"country_pin":"NL","threshold_pct":94}`)
	pResp := authReq(t, http.MethodPost, ts.URL+"/v1/pools", token, poolBody, "application/json")
	defer pResp.Body.Close()
	if pResp.StatusCode != http.StatusCreated {
		b, _ := io.ReadAll(pResp.Body)
		t.Fatalf("POST /v1/pools failed (%d): %s", pResp.StatusCode, b)
	}

	// Non-loopback pool via REST API -> 400 Bad Request
	badPool := bytes.NewBufferString(`{"id":"pool-bad","listen_host":"0.0.0.0","listen_port":0}`)
	badResp := authReq(t, http.MethodPost, ts.URL+"/v1/pools", token, badPool, "application/json")
	defer badResp.Body.Close()
	if badResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for 0.0.0.0 pool, got %d", badResp.StatusCode)
	}

	// Locations endpoint
	locResp := authReq(t, http.MethodGet, ts.URL+"/v1/locations", token, nil, "")
	defer locResp.Body.Close()
	if locResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/locations status=%d", locResp.StatusCode)
	}

	// Status snapshot
	stResp := authReq(t, http.MethodGet, ts.URL+"/v1/status", token, nil, "")
	defer stResp.Body.Close()
	if stResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/status status=%d", stResp.StatusCode)
	}
}
