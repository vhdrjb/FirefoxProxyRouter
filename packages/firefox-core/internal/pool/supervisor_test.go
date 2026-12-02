package pool

import (
	"context"
	"fmt"
	"io"
	"net"
	"sync"
	"testing"
	"time"

	"golang.org/x/net/proxy"

	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/accounts"
	ipproxy "github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/proxy"
)

type mockZeroDropDialer struct {
	mu          sync.Mutex
	activeID    string
	echoBackend string
}

func (m *mockZeroDropDialer) OpenTunnel(_ string) (net.Conn, error) {
	return net.DialTimeout("tcp", m.echoBackend, 3*time.Second)
}

func (m *mockZeroDropDialer) SwitchAccountNow() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.activeID == "fx-acc-1" {
		m.activeID = "fx-acc-2"
	} else {
		m.activeID = "fx-acc-1"
	}
	return nil
}

func (m *mockZeroDropDialer) ActiveAccountID() string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.activeID
}

func (m *mockZeroDropDialer) Transport() string { return "h2" }

func (m *mockZeroDropDialer) SelectedCandidate() ipproxy.Candidate {
	return ipproxy.Candidate{Addr: "nl-ams.mozilla-fastly.test:443", CountryCode: "NL"}
}

func (m *mockZeroDropDialer) Close() error { return nil }

func startEchoServer(t *testing.T) string {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen echo: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, _ = io.Copy(c, c)
			}(conn)
		}
	}()
	return ln.Addr().String()
}

func TestSleepingPoolSnapshotKeepsPersistedActiveAccount(t *testing.T) {
	dataDir := t.TempDir()
	store, err := accounts.OpenStore(dataDir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	if err := store.Save(accounts.Account{
		ID:      "fx-acc-1",
		Email:   "one@example.test",
		Status:  accounts.StatusReady,
		AddedAt: time.Now(),
	}); err != nil {
		t.Fatalf("save account: %v", err)
	}

	spec := PoolSpec{
		ID:         "pool-default",
		Name:       "Primary",
		ListenHost: "127.0.0.1",
		ListenPort: 0,
		AccountIDs: []string{"fx-acc-1"},
		IsDefault:  true,
	}
	sup := NewSupervisor(dataDir, "", store)
	if _, err := sup.UpsertPool(spec); err != nil {
		t.Fatalf("upsert pool: %v", err)
	}
	if err := sup.SwitchAccountNow(spec.ID, "fx-acc-1"); err != nil {
		t.Fatalf("activate account: %v", err)
	}
	if got := sup.ListPools()[0].ActiveAccountID; got != "fx-acc-1" {
		t.Fatalf("sleeping pool lost its selected account, got %q", got)
	}
	sup.Shutdown()

	// A fresh supervisor must restore the same selection from the pool state file.
	restarted := NewSupervisor(dataDir, "", store)
	t.Cleanup(restarted.Shutdown)
	if _, err := restarted.UpsertPool(spec); err != nil {
		t.Fatalf("upsert restarted pool: %v", err)
	}
	if got := restarted.ListPools()[0].ActiveAccountID; got != "fx-acc-1" {
		t.Fatalf("restart lost persisted active account, got %q", got)
	}
}

func TestMultiPortPoolsZeroDropSwitchAndPortPolicy(t *testing.T) {
	dataDir := t.TempDir()
	store, err := accounts.OpenStore(dataDir)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}

	echoAddr := startEchoServer(t)
	sup := NewSupervisor(dataDir, "", store)
	t.Cleanup(sup.Shutdown)

	sup.CustomUpstreamBuilder = func(_ context.Context, _ *managedPool) (UpstreamDialer, error) {
		return &mockZeroDropDialer{
			activeID:    "fx-acc-1",
			echoBackend: echoAddr,
		}, nil
	}

	// 1. Reject non-loopback 0.0.0.0 bindings strictly
	if _, err := sup.UpsertPool(PoolSpec{
		ID:         "bad-public-pool",
		Name:       "Unsafe",
		ListenHost: "0.0.0.0",
		ListenPort: 0,
	}); err != ErrNonLoopbackRejected {
		t.Fatalf("expected ErrNonLoopbackRejected for 0.0.0.0, got %v", err)
	}

	// 2. Spin up two concurrent loopback pools (default + country-pinned secondary)
	snap1, err := sup.UpsertPool(PoolSpec{
		ID:         "pool-default",
		Name:       "Master Waterfall",
		ListenHost: "127.0.0.1",
		ListenPort: 0,
		Username:   "foxuser",
		Password:   "foxsecret",
		IsDefault:  true,
	})
	if err != nil {
		t.Fatalf("upsert pool-default: %v", err)
	}

	snap2, err := sup.UpsertPool(PoolSpec{
		ID:         "pool-de",
		Name:       "Germany Pin",
		ListenHost: "127.0.0.1",
		ListenPort: 0,
		Username:   "foxuser",
		Password:   "foxsecret",
		CountryPin: "de",
	})
	if err != nil {
		t.Fatalf("upsert pool-de: %v", err)
	}

	if snap1.ListenAddr == snap2.ListenAddr {
		t.Fatalf("expected distinct loopback ports, got %s", snap1.ListenAddr)
	}

	// 3. Reject wrong RFC 1929 SOCKS5 password
	badDialer, err := proxy.SOCKS5("tcp", snap1.ListenAddr, &proxy.Auth{
		User:     "foxuser",
		Password: "wrong-password",
	}, proxy.Direct)
	if err != nil {
		t.Fatalf("socks5 client init: %v", err)
	}
	if c, err := badDialer.Dial("tcp", "example.com:443"); err == nil {
		_ = c.Close()
		t.Fatalf("expected SOCKS5 auth failure with wrong password")
	}

	// 4. Reject disallowed Mozilla TCP port (SSH port 22) and increment RefusedPortCount
	goodDialer, err := proxy.SOCKS5("tcp", snap1.ListenAddr, &proxy.Auth{
		User:     "foxuser",
		Password: "foxsecret",
	}, proxy.Direct)
	if err != nil {
		t.Fatalf("socks5 client init: %v", err)
	}
	if c, err := goodDialer.Dial("tcp", "github.com:22"); err == nil {
		_ = c.Close()
		t.Fatalf("expected disallowed TCP port 22 to be refused by Mozilla port filter")
	}

	// 5. Open long-lived TCP stream on allowed port 443, hot-swap account mid-stream, verify zero dropped bytes!
	conn1, err := goodDialer.Dial("tcp", "cloudflare.com:443")
	if err != nil {
		t.Fatalf("dial allowed port 443 on pool-default: %v", err)
	}
	defer conn1.Close()

	payloadBefore := []byte("chunk-before-wise-switch-1234567890")
	if _, err := conn1.Write(payloadBefore); err != nil {
		t.Fatalf("write before switch: %v", err)
	}
	replyBefore := make([]byte, len(payloadBefore))
	if _, err := io.ReadFull(conn1, replyBefore); err != nil {
		t.Fatalf("read before switch: %v", err)
	}
	if string(replyBefore) != string(payloadBefore) {
		t.Fatalf("mismatch before switch: %q", replyBefore)
	}

	// Trigger zero-drop SwitchAccountNow while conn1 remains open!
	if err := sup.SwitchAccountNow("pool-default", "fx-acc-2"); err != nil {
		t.Fatalf("SwitchAccountNow failed: %v", err)
	}

	// Existing stream conn1 MUST still transmit & receive cleanly with zero interruption!
	payloadAfter := []byte("chunk-after-wise-switch-still-alive!")
	if _, err := conn1.Write(payloadAfter); err != nil {
		t.Fatalf("write on open stream after switch: %v", err)
	}
	replyAfter := make([]byte, len(payloadAfter))
	if _, err := io.ReadFull(conn1, replyAfter); err != nil {
		t.Fatalf("read on open stream after switch: %v", err)
	}
	if string(replyAfter) != string(payloadAfter) {
		t.Fatalf("mismatch after switch: %q", replyAfter)
	}

	// Open a second stream after switch -> should be attributed to fx-acc-2!
	conn2, err := goodDialer.Dial("tcp", "mozilla.org:443")
	if err != nil {
		t.Fatalf("dial second stream after switch: %v", err)
	}
	msg2 := []byte("second-account-traffic")
	_, _ = conn2.Write(msg2)
	buf2 := make([]byte, len(msg2))
	_, _ = io.ReadFull(conn2, buf2)
	_ = conn2.Close()

	metrics := sup.AccountMetrics()
	acc1 := metrics["fx-acc-1"]
	acc2 := metrics["fx-acc-2"]
	expectedAcc1 := uint64(len(payloadBefore) + len(payloadAfter))
	if acc1.UpBytes != expectedAcc1 || acc1.DownBytes != expectedAcc1 {
		t.Fatalf("expected fx-acc-1 bytes=%d, got up=%d down=%d", expectedAcc1, acc1.UpBytes, acc1.DownBytes)
	}
	if acc2.UpBytes != uint64(len(msg2)) {
		t.Fatalf("expected fx-acc-2 up=%d, got %d", len(msg2), acc2.UpBytes)
	}

	pools := sup.ListPools()
	if len(pools) != 2 {
		t.Fatalf("expected 2 pools, got %d", len(pools))
	}
	var foundDefault PoolSnapshot
	for _, p := range pools {
		if p.ID == "pool-default" {
			foundDefault = p
		}
	}
	if foundDefault.RefusedPortCount != 1 {
		t.Fatalf("expected RefusedPortCount=1 for port 22, got %d", foundDefault.RefusedPortCount)
	}
	if foundDefault.ActiveAccountID != "fx-acc-2" {
		t.Fatalf("expected ActiveAccountID=fx-acc-2, got %s", foundDefault.ActiveAccountID)
	}
	fmt.Printf("Verified zero-drop switch: acc1=%dB acc2=%dB refused=%d\n", acc1.UpBytes, acc2.UpBytes, foundDefault.RefusedPortCount)
}
