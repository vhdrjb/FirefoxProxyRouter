# Changelog

All notable changes to `FirefoxProxyRouter` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Changed
- Removed Cloudflare Tunnel services, ingress provisioning, and Tunnel-specific client link rewriting.
- Domain configuration now creates DNS-only A records pointing to the VPS public IPv4; direct V2Ray inbounds use their actual VPS port.
- Switched deployment to host networking for direct inbound listeners; UFW controls public ports and preserves SSH.

## [0.4.0] - 2026-11-30

### Added
- **Custom TUN-Free Go Firefox Core (`packages/firefox-core`)**:
  - Multi-listener RFC 1929 authenticated loopback SOCKS5/HTTP proxy pools (`127.0.0.1:10810..10899`) with zero TUN/netlink/OS-routing code (`cap_drop: ["ALL"]`, `UID 10001`).
  - uTLS Firefox 160 TLS fingerprint, DNS-over-HTTPS Encrypted Client Hello (ECH), and ClientHello DPI fragmentation (`auto`, `sni`, `first-byte`, `record`).
  - Interactive Mozilla FxA sign-in (Email OTP / 2FA TOTP / CAPTCHA challenges), `.zip` account token backup import/export, and AES-256-GCM encrypted bulk `email:password` onboarding queue.
- **Wise Account Switcher & Multi-Strategy Supervisor**:
  - Zero-drop HTTP/2 & HTTP/3 `UpdateToken` hot-swapping across 50 GiB Firefox accounts at configurable soft quota threshold (default `94%`).
  - *Priority Waterfall*, *Earliest Monthly Reset First*, and *Balanced Slice* rotation strategies + *Last-Standing 100% Override* and automatic monthly reset recovery.
- **Headless `3x-ui` V2Ray Orchestrator & SSRF-Safe Xray Routing Compiler**:
  - Full inbound management across `VLESS`, `VMess`, `Trojan`, `Shadowsocks`, `WireGuard`, `AmneziaWG`, `Hysteria2`, `TUIC v5`, and `MTProto`.
  - Configurable Non-Web Port Fallback (*Strict Block*, *Direct VPS*, *WARP*, *Custom SOCKS5*) with unconditional `geoip:private` / loopback SSRF blackholing.
  - Client share URI, QR code, Base64 subscription, and Clash/Mihomo YAML subscription generator.
- **Zero-Reconfig `3x-ui` SQLite (`x-ui.db`) Migration Wizard**:
  - Automatic `v2.x` and `v3.x` `x-ui.db` parser, Pre-Flight Readiness Analyzer, and atomic rollback-safe executor preserving client UUIDs/secrets, `subId`s, custom subscription paths, `up`/`down` traffic counters, and `expiryTime`.
- **Cloudflare Tunnel (`cloudflared`) & Anycast VPS IP Cloaking**:
  - Automated Cloudflare Tunnel provisioning, proxied DNS `CNAME` creation, outer `TLS :443` link rewriting, Clean Cloudflare IP fan-out, and VPS origin IP stealth verification.
- **Aurora React 19 Web Control Panel & Live Destination Connection Tester**:
  - Real-time animated packet pipeline topology, Recharts live/historical bandwidth analytics, drag-and-drop account chain, and interactive **Destination Connection Tester** (`POST /api/routing/connection-test`) for testing any URL, domain, IP, or `host:port`.
- **Hardened Ubuntu 22.04 / 24.04 Deployment Stack (`deploy/`)**:
  - Multi-stage Dockerfiles (`Dockerfile.firefox-core`, `Dockerfile.panel`), `docker-compose.yml`, one-line `install.sh` (TCP BBR + UFW `tunnel` / `cdn_origin_lock` / `standard` stealth profiles), and `foxrouter` operator TUI/CLI.
