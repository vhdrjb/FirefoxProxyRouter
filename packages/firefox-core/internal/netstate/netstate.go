// Package netstate reports local network interface readiness without reading
// or modifying OS routing tables or TUN devices.
package netstate

import (
	"net"
	"slices"
	"strings"
	"sync/atomic"
)

var reported atomic.Int32

func Report(connected bool) {
	if connected {
		reported.Store(1)
	} else {
		reported.Store(2)
	}
}

func ReportedDown() bool { return reported.Load() == 2 }

func Connected() bool {
	switch reported.Load() {
	case 1:
		return true
	case 2:
		return false
	}
	return true
}

func Current() (string, bool) {
	id := RouteIdentity()
	return id, id != ""
}

func RouteIdentity() string {
	if ReportedDown() {
		return ""
	}
	interfaces, err := net.Interfaces()
	if err != nil {
		return ""
	}
	var parts []string
	for _, iface := range interfaces {
		if iface.Flags&net.FlagUp == 0 || iface.Flags&(net.FlagLoopback|net.FlagPointToPoint) != 0 {
			continue
		}
		addresses, _ := iface.Addrs()
		for _, address := range addresses {
			ip, _, _ := net.ParseCIDR(address.String())
			if ip != nil && ip.IsGlobalUnicast() {
				parts = append(parts, iface.Name+"="+ip.String())
			}
		}
	}
	slices.Sort(parts)
	return strings.Join(parts, ";")
}
