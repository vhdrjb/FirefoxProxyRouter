# Changelog

All notable changes to `FirefoxProxyRouter` are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Added
- **3x-ui-compatible inbound & client creation (1:1 port of MHSanaei/3x-ui creation semantics)**:
  - Server-side REALITY keypair generation on inbound creation (node:crypto X25519, byte-identical to `xray x25519` wire format); full 3x-ui REALITY `streamSettings` payload (`target`+`dest`, `serverNames`, `shortIds`, `settings{publicKey,fingerprint,spiderX}`).
  - `GET /api/server/getNewX25519Cert` (runs `xray x25519`, 3x-ui's colon-split output parser, node:crypto fallback) and `GET /api/server/getNewUUID`.
  - 3x-ui client creation semantics everywhere: server-minted UUID, 16-char lowercase-alphanumeric `subId`, global email uniqueness (`Duplicate email` → HTTP 409), `subId` uniqueness, `client_crud.go` character validation.
  - 3x-ui tag composition (`in-<port>-<tcp|udp|tcpudp>`, `-2…-99` dedupe, port-conflict-aware transport bits), `fillStreamDefaults` sub-settings shells, and `method`→`network` streamSettings canonicalization.
  - `x-ui.db` migration now routes imported inbounds through the same canonicalization, and imported + newly added clients share the 3x-ui creation semantics; migration e2e test (preview → execute → compile → share link) added.
  - **Enable REALITY** no longer fails on Xray-core ≥ 26 keygen output (`Password (PublicKey):`); conversion falls back to node:crypto if the xray binary is unavailable.
- `POST /api/inbounds` / `PUT /api/inbounds/:id` responses no longer leak `raw*Json` (REALITY private key stays server-side).
- Share links emit the configured uTLS fingerprint (`realitySettings.settings.fingerprint` / `tlsSettings.settings.fingerprint`) instead of a hardcoded value; default REALITY fingerprint is `chrome` (3x-ui default).
- New Native-Inbound dialog: REALITY keypair is auto-generated on the server at creation time; optional fingerprint picker and Short ID override.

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
