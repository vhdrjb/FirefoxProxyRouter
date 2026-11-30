// Command foxrouter-core runs the customized, TUN-free Mozilla Firefox VPN
// multi-account SOCKS5/HTTP proxy engine for Ubuntu VPS deployments.
//
// Host Safety Invariant:
//   - Zero TUN adapter creation, zero netlink/iptables/route table access.
//   - Binds strictly to defined loopback SOCKS5/HTTP ports (127.0.0.1:10810..1081N)
//     and a bearer-protected local control API (127.0.0.1:10820).
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/accounts"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/controlapi"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/guardian"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/logx"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/pool"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/securefile"
	"github.com/vhdrjb/FirefoxProxyRouter/packages/firefox-core/internal/version"
)

func main() {
	var (
		dataDir            = flag.String("data-dir", "./user-data", "Directory storing account credentials and pool state")
		apiListen          = flag.String("api-listen", "127.0.0.1:10820", "Local HTTP control API listen address")
		defaultSocksListen = flag.String("default-socks-listen", "127.0.0.1:10810", "Default primary SOCKS5/HTTP pool listen address (must be 127.0.0.1:<port>)")
		socksUser          = flag.String("socks-user", os.Getenv("FOXROUTER_SOCKS_USER"), "Default pool SOCKS5 username")
		socksPass          = flag.String("socks-pass", os.Getenv("FOXROUTER_SOCKS_PASSWORD"), "Default pool SOCKS5 password")
		internalToken      = flag.String("internal-token", os.Getenv("FOXROUTER_INTERNAL_TOKEN"), "Shared secret for X-FoxRouter-Internal-Token")
		guardianEndpoint   = flag.String("guardian-endpoint", guardian.DefaultEndpoint, "Mozilla Guardian endpoint URL")
		verbose            = flag.Bool("verbose", false, "Enable debug logging")
		showVersion        = flag.Bool("version", false, "Print version and exit")
	)
	flag.Parse()

	if *showVersion {
		fmt.Println(version.Current)
		return
	}

	if *verbose {
		logx.Verbose.Store(true)
	}

	absDataDir, err := filepath.Abs(*dataDir)
	if err != nil {
		logx.Error("resolving data-dir: %v", err)
		os.Exit(1)
	}
	if err := os.MkdirAll(absDataDir, 0o700); err != nil {
		logx.Error("creating data-dir %s: %v", absDataDir, err)
		os.Exit(1)
	}

	token, err := resolveOrCreateToken(absDataDir, *internalToken)
	if err != nil {
		logx.Error("initializing internal token: %v", err)
		os.Exit(1)
	}

	host, portStr, err := net.SplitHostPort(*defaultSocksListen)
	if err != nil {
		logx.Error("invalid -default-socks-listen %q: %v", *defaultSocksListen, err)
		os.Exit(2)
	}
	portNum, err := strconv.Atoi(portStr)
	if err != nil {
		logx.Error("invalid port in -default-socks-listen: %v", err)
		os.Exit(2)
	}

	store, err := accounts.OpenStore(absDataDir)
	if err != nil {
		logx.Error("opening Firefox account store: %v", err)
		os.Exit(1)
	}

	supervisor := pool.NewSupervisor(absDataDir, *guardianEndpoint, store)
	defer supervisor.Shutdown()

	_, err = supervisor.UpsertPool(pool.PoolSpec{
		ID:           "pool-default",
		Name:         "Primary Wise-Switch Waterfall",
		ListenHost:   host,
		ListenPort:   portNum,
		Username:     *socksUser,
		Password:     *socksPass,
		Transport:    "h2",
		Sessions:     1,
		ThresholdPct: 94,
		IsDefault:    true,
	})
	if err != nil {
		logx.Error("starting default SOCKS5 pool: %v", err)
		os.Exit(1)
	}

	apiSrv, err := controlapi.NewServer(controlapi.ServerConfig{
		DataDir:          absDataDir,
		InternalToken:    token,
		GuardianEndpoint: *guardianEndpoint,
		Store:            store,
		PoolSupervisor:   supervisor,
	})
	if err != nil {
		logx.Error("creating control API server: %v", err)
		os.Exit(1)
	}

	httpServer := &http.Server{
		Addr:              *apiListen,
		Handler:           apiSrv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logx.Info("foxrouter-core control API listening on http://%s (TUN-free, loopback-isolated)", *apiListen)
		if serveErr := httpServer.ListenAndServe(); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			errCh <- serveErr
		}
	}()

	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, syscall.SIGINT, syscall.SIGTERM)

	select {
	case sig := <-sigCh:
		logx.Info("received signal %s; shutting down foxrouter-core cleanly", sig)
	case serveErr := <-errCh:
		logx.Error("control API listener failed: %v", serveErr)
		os.Exit(1)
	}

	shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	_ = httpServer.Shutdown(shutdownCtx)
}

func resolveOrCreateToken(dataDir, provided string) (string, error) {
	trimmed := strings.TrimSpace(provided)
	tokenPath := filepath.Join(dataDir, "local-api.token")
	if trimmed != "" {
		_ = securefile.WritePrivate(tokenPath, []byte(trimmed+"\n"))
		return trimmed, nil
	}
	if existing, err := os.ReadFile(tokenPath); err == nil {
		if t := strings.TrimSpace(string(existing)); t != "" {
			return t, nil
		}
	}
	var raw [24]byte
	if _, err := rand.Read(raw[:]); err != nil {
		return "", err
	}
	generated := hex.EncodeToString(raw[:])
	if err := securefile.WritePrivate(tokenPath, []byte(generated+"\n")); err != nil {
		return "", err
	}
	return generated, nil
}
