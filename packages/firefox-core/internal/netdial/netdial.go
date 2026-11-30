// Package netdial provides standard userspace socket dialers with loop-detection
// tracking. Unlike desktop TUN clients, it NEVER uses SO_BINDTODEVICE, TUN
// interfaces, or OS route manipulation, guaranteeing host VPS network safety.
package netdial

import (
	"context"
	"net"
	"net/netip"
	"strings"
	"sync"
	"syscall"
	"time"
)

const ownWindow = 10 * time.Second
const maxOwnDials = 256

var ownDials struct {
	mu sync.Mutex
	at map[string]time.Time
}

var ownNow = time.Now

func Control(_ string, _ string, _ syscall.RawConn) error {
	return nil
}

func Dialer(timeout time.Duration) *net.Dialer {
	return &net.Dialer{
		Timeout: timeout,
		Control: func(_ string, address string, _ syscall.RawConn) error {
			noteOwn(address)
			return nil
		},
	}
}

func ClientDialer(timeout time.Duration) *net.Dialer {
	return &net.Dialer{Timeout: timeout}
}

func DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	return Dialer(0).DialContext(ctx, network, address)
}

func LookupNetIP(ctx context.Context, host string) ([]netip.Addr, error) {
	return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
}

func ListenUDP(dst netip.Addr) (*net.UDPConn, error) {
	dst = dst.Unmap()
	network := "udp4"
	if dst.Is6() {
		network = "udp6"
	}
	var lc net.ListenConfig
	pc, err := lc.ListenPacket(context.Background(), network, ":0")
	if err != nil {
		return nil, err
	}
	return pc.(*net.UDPConn), nil
}

func OwnDial(target string) bool {
	key := ownKey(target)
	if key == "" {
		return false
	}
	ownDials.mu.Lock()
	defer ownDials.mu.Unlock()
	at, ok := ownDials.at[key]
	return ok && ownNow().Sub(at) <= ownWindow
}

func noteOwn(address string) {
	key := ownKey(address)
	if key == "" {
		return
	}
	now := ownNow()
	ownDials.mu.Lock()
	defer ownDials.mu.Unlock()
	if ownDials.at == nil {
		ownDials.at = map[string]time.Time{}
	}
	if len(ownDials.at) >= maxOwnDials {
		for k, at := range ownDials.at {
			if now.Sub(at) > ownWindow {
				delete(ownDials.at, k)
			}
		}
		if len(ownDials.at) >= maxOwnDials {
			return
		}
	}
	ownDials.at[key] = now
}

func ownKey(address string) string {
	if ap, err := netip.ParseAddrPort(address); err == nil {
		if ap.Addr().Unmap().IsLoopback() {
			return ""
		}
		return netip.AddrPortFrom(ap.Addr().Unmap().WithZone(""), ap.Port()).String()
	}
	if host, _, err := net.SplitHostPort(address); err == nil && strings.EqualFold(host, "localhost") {
		return ""
	}
	return strings.ToLower(address)
}
