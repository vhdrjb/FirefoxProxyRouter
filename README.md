<div align="center">

# 🦊 FirefoxProxyRouter (`FoxRouter Aurora`)

**Turn multiple 50 GiB Mozilla Firefox VPN accounts into a zero-drop, high-speed Ubuntu VPS Proxy Router — powered by a 100% TUN-free Go Core, full `3x-ui` V2Ray multi-protocol engine, zero-reconfig `x-ui.db` SQLite migration, and Cloudflare Tunnel VPS IP cloaking.**

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-orange.svg)](./LICENSE)
[![Ubuntu](https://img.shields.io/badge/Ubuntu-22.04%20%7C%2024.04%20LTS-E95420?logo=ubuntu&logoColor=white)](./deploy/install.sh)
[![Go](https://img.shields.io/badge/Go-1.24%20TUN--Free%20Core-00ADD8?logo=go&logoColor=white)](./packages/firefox-core)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8%20Strict-3178C6?logo=typescript&logoColor=white)](./apps/server)
[![React](https://img.shields.io/badge/React%2019-Aurora%20Web%20Panel-61DAFB?logo=react&logoColor=black)](./apps/web)
[![Cloudflare Tunnel](https://img.shields.io/badge/Stealth-Cloudflare%20Tunnel%20Ready-F38020?logo=cloudflare&logoColor=white)](#%EF%B8%8F-cloudflare-tunnel--vps-ip-cloaking)

[Why FoxRouter?](#-why-firefoxproxyrouter) •
[Architecture](#-system-architecture) •
[1-Minute Ubuntu Install](#-1-minute-ubuntu-2204--2404-install) •
[Zero-Reconfig `3x-ui` Migration](#-zero-reconfig-3x-ui-x-uidb-migration) •
[Cloudflare Stealth](#%EF%B8%8F-cloudflare-tunnel--vps-ip-cloaking) •
[Protocol Matrix](#-protocol--transport-matrix) •
[Development](#-local-development--testing)

</div>

---

## ✨ Why `FirefoxProxyRouter`?

Running desktop VPN clients on a Linux VPS breaks SSH and hijacks incoming proxy sockets because TUN interfaces overwrite system routing tables. Meanwhile, individual Mozilla Firefox VPN accounts have a **50 GiB/month** bandwidth cap and Fastly relays only forward web-port traffic.

**`FirefoxProxyRouter` solves every piece of this puzzle in one cohesive Ubuntu appliance:**

- 🔒 **Zero-TUN Host Route Safety (`packages/firefox-core`)** — Custom static Go daemon (`CGO_ENABLED=0`, `cap_drop: ["ALL"]`, unprivileged `UID 10001`) with **100% of TUN, netlink, WFP, and OS-routing code stripped out**. Listens strictly on authenticated loopback SOCKS5/HTTP ports (`127.0.0.1:10810..10899`), mathematically guaranteeing your Ubuntu SSH, `cloudflared`, and incoming V2Ray sockets are never hijacked.
- 🔄 **Zero-Drop Wise Account Switcher** — Chain `N` × 50 GiB Firefox accounts (`10 accounts = 500 GiB/mo`). Automatically hot-swaps upstream Fastly `UpdateToken` credentials at a configurable soft threshold (default **94% = 47.0 GiB**) in `<25 ms` **without dropping active TCP/UDP streams**.
- 📦 **Drop-In `3x-ui` (`x-ui.db`) Zero-Reconfig Migration** — Upload an existing `/etc/x-ui/x-ui.db` (**v2.x** or **v3.x**) from another server. Preserves every inbound port, protocol, UUID/password, REALITY keypair, `subId`, custom subscription path, `expiryTime`, and byte-exact `up`/`down` traffic counter — **your existing users connect immediately without changing a single client config**.
- 🛡️ **Cloudflare Tunnel (`cloudflared`) Public IP Cloaking** — Expose `WS`, `XHTTP` (SplitHTTP), `HTTPUpgrade`, and `gRPC` V2Ray inbounds through outbound QUIC Cloudflare Tunnels so your Ubuntu VPS has **zero open public proxy ports** and its origin IP is 100% hidden behind Cloudflare Anycast (`AS13335`).
- 🧪 **Live Destination Connection Tester** — Built-in diagnostic probe inside the web panel to test any URL, domain, IP, or `host:port` through any Firefox SOCKS5 pool, inspecting SSRF bogon rules, Xray port routing, TLS 1.3 negotiation, exit IP/country, and hop-by-hop latency.
- 🎨 **Aurora Real-Time Web Control Center** — React 19 + Tailwind CSS v4 + Framer Motion + Recharts glassmorphic dashboard with live animated packet-flow topology, drag-and-drop account chains, QR codes, and real-time SSE telemetry.

---

## 🏗️ System Architecture

```text
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │  Client Apps: v2rayNG · Shadowrocket · Streisand · Hiddify · Mihomo · WG     │
  └──────────────────────────────────────┬───────────────────────────────────────┘
                                         │
          Outer TLS 1.3 :443 (Anycast)   │   or Direct REALITY / HY2 / AmneziaWG
                                         ▼
  ┌──────────────────────────────────────────────┐
  │ Cloudflare Tunnel (`cloudflared` QUIC Edge)  │  ◄── 0 Open Public VPS Ports!
  └──────────────────────┬───────────────────────┘
                         │ 127.0.0.1:24080..24099 (Shared Container Loopback)
                         ▼
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │ Headless `3x-ui` + `Xray-core` Multi-Protocol Engine                         │
  │  ├─ Rule #1: SSRF & Private/Loopback Bogon Guard (`geoip:private` ──► drop)  │
  │  ├─ Rule #2: Mozilla Allowed TCP (80,443,8080,8443) & UDP ──► Firefox Pool   │
  │  └─ Rule #3: Non-Web Ports ──► [Strict Block | Direct VPS | WARP / SOCKS5]   │
  └──────────────────────────────────────┬───────────────────────────────────────┘
                                         │ 127.0.0.1:10810..1081N (RFC 1929 SOCKS5)
                                         ▼
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │ Custom Go `foxrouter-core` (`packages/firefox-core` — Zero TUN, UID 10001)   │
  │  ├─ uTLS Firefox 160 Fingerprint + DoH ECH + ClientHello DPI Fragmentation   │
  │  ├─ Multi-Pool Country Pinning (e.g. :10810 Auto, :10811 DE, :10812 US)      │
  │  └─ Wise-Switcher (`Waterfall` | `Earliest Reset` | `Balanced` @ 94% Quota)  │
  └──────────────────────────────────────┬───────────────────────────────────────┘
                                         │ Multiplexed HTTP/2 & HTTP/3 CONNECT
                                         ▼
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │ Mozilla Fastly Anycast Relays (30+ Countries: NL, DE, SE, CH, GB, US, SG...) │
  └──────────────────────────────────────────────────────────────────────────────┘
```

---

## 🚀 1-Minute Ubuntu 22.04 / 24.04 Install

Requirements: Fresh or existing **Ubuntu 22.04 LTS** or **24.04 LTS** (`x86_64` / `arm64`) VPS.

**One-command install** (requires `curl` and `tar`; no Git checkout needed):

```bash
sudo bash -c 'set -e; f=$(mktemp); trap '\''rm -f -- "$f"'\'' EXIT; curl -fsSL https://raw.githubusercontent.com/vhdrjb/FirefoxProxyRouter/main/install.sh -o "$f"; bash "$f"'
```

The command runs code from `main` as root. To review it first or install from a specific revision, use the manual checkout below. The default install directory is `/opt/foxrouter`. If SSH uses a non-default port, use the manual install and pass `--ssh-port <port>` so UFW preserves access.

**Manual install:**

```bash
git clone https://github.com/vhdrjb/FirefoxProxyRouter.git /opt/foxrouter
cd /opt/foxrouter
sudo bash deploy/install.sh
```

**Non-interactive CLI install with automatic Cloudflare Subdomain + Tunnel creation:**

```bash
sudo bash deploy/install.sh \
  --cf-api-token "<CLOUDFLARE_API_TOKEN>" \
  --cf-domain "yourdomain.com" \
  --cf-panel-subdomain "panel" \
  --cf-sub-subdomain "sub"
```

**Or expose the Panel directly on your VPS Public IP / Domain (`0.0.0.0:3000`):**

```bash
sudo bash deploy/install.sh --firewall-profile standard --panel-port 3000
```

### What `install.sh` Configures Automatically
1. **Kernel Network Tuning (`99-foxrouter-bbr.conf`)**: Enables **TCP BBR** + `fq` qdisc and expands UDP socket buffers (`rmem_max` / `wmem_max` = `32 MiB`) for high-throughput `cloudflared` QUIC, Hysteria2, and HTTP/3 sessions.
2. **Cryptographic Vault Bootstrap**: Generates 256-bit random keys for `FOXROUTER_MASTER_KEY` (AES-256-GCM at-rest secret vault), `FOXROUTER_INTERNAL_TOKEN`, `FOXROUTER_SOCKS_PASSWORD`, and initial admin credentials.
3. **Automatic Cloudflare Subdomain & Tunnel Provisioning**: When given a Cloudflare API Token (`Zone:Read`, `DNS:Edit`, `Cloudflare Tunnel:Edit`) and your domain, automatically discovers your `Zone ID` & `Account ID`, creates/reuses a named Cloudflare Tunnel, creates proxied `CNAME` records (`panel.<domain>`, `sub.<domain>`), and launches `cloudflared`.
4. **Restricted-Network Auto-Fallback**: Automatically falls back to Ubuntu APT `docker.io` + `docker-compose-v2` and Docker Hub registry mirrors if `get.docker.com` or `registry-1.docker.io` return `403 Forbidden`.
5. **UFW Stealth Firewall Profiles**:
   - **`tunnel` *(Default — Maximum Stealth)***: Binds the web panel & inbounds strictly to `127.0.0.1`. Opens **only SSH** on UFW — zero open proxy/panel ports on the public internet.
   - **`cdn_origin_lock`**: Restricts inbound TCP `:443` strictly to official Cloudflare `AS13335` IPv4/IPv6 CIDR blocks so IP scanners (`Censys` / `Shodan`) cannot discover your origin server.
   - **`standard`**: Binds the panel to `0.0.0.0:<port>` and opens the panel & V2Ray ports for direct Public IP / Domain access while keeping `foxrouter-core` (`:10810`, `:10820`) strictly on loopback.

### `foxrouter` Server Management CLI

```bash
sudo foxrouter                        # Launch interactive Ubuntu operator TUI
sudo foxrouter status                 # Container health, loopback sockets & API status
sudo foxrouter credentials            # Display public/Cloudflare/local panel URLs & credentials
sudo foxrouter cloudflare-auto        # Auto-create Cloudflare subdomain + Tunnel & connect panel
sudo foxrouter expose-public          # Open panel on VPS Public IP / Domain (0.0.0.0)
sudo foxrouter expose-local           # Lock panel back to 127.0.0.1 stealth mode
sudo foxrouter logs                   # Tail unified service logs
sudo foxrouter reset-password         # Rotate panel admin password
sudo foxrouter backup                 # Snapshot SQLite DBs, certs & Firefox tokens
sudo foxrouter tunnel-start           # (Re)start the cloudflared connector & wait for /ready (fixes 1033)
sudo foxrouter delete --yes           # COMPLETELY remove FoxRouter (SSH is always preserved)
```

### 🗑️ Complete Delete / Uninstall

Three equivalent entry points, all delegating to `deploy/delete.sh`:

```bash
sudo bash deploy/install.sh --delete            # or --uninstall / --purge (interactive menu option 5)
sudo bash deploy/delete.sh --dry-run            # preview every step without changing anything
sudo foxrouter delete --yes                     # CLI (also `foxrouter uninstall --purge --yes`)
```

It removes **containers** (`foxrouter-panel`, `foxrouter-firefox-core`, `foxrouter-xui`, `foxrouter-cloudflared`), **named volumes** (`panel_data`, `firefox_core_data`, `xui_db`, `xui_certs`), **built images**, `/opt/foxrouter`, `/usr/local/bin/foxrouter`, `/etc/sysctl.d/99-foxrouter-bbr.conf`, and **FoxRouter UFW rules** — while re-asserting `ufw allow <SSH_PORT>/tcp` before and after cleanup so SSH is never lost.

| Flag | Effect |
| :--- | :--- |
| `-y` / `--yes` | Skip the `delete` confirmation prompt (automation / cloud-init) |
| `--dry-run` | Print every command that would run; change nothing |
| `--keep-volumes` | Preserve accounts, `x-ui.db` and certificates |
| `--keep-images` | Preserve Docker images |
| `--keep-ufw` | Leave firewall rules alone |
| `--install-dir <dir>` / `--ssh-port <port>` | Customize paths and the preserved SSH port |

`sudo foxrouter uninstall` (without `--purge`) stays conservative: it only stops the stack and removes the CLI, keeping volumes and backups.

---

## 🔄 Wise Firefox Account Switching & Onboarding

### Three Onboarding Methods
| Method | Description |
| :--- | :--- |
| **Interactive FxA Login** | Sign in directly from the panel with real-time challenge handling for **Email OTP**, **2FA TOTP**, and **CAPTCHA** verification. |
| **`.zip` Token Backup** | Drag-and-drop `.zip` account token archives (compatible with `arman-vpn-client` backups) with pre-import account preview and 1-click export. |
| **Bulk `email:password` Queue** | Paste dozens of accounts at once — encrypted at rest with **AES-256-GCM** (`scrypt`-derived vault) and onboarded with rate-limit-safe backoff. |

### Pending & Verifying Accounts (survives refresh)

Any account that is mid-sign-in — `starting`, `email_code`, `totp`, `unblock_code`, `captcha`, `failed` — plus every `queued` / `needs_challenge` bulk row is now rendered in a dedicated **Pending & Verifying Accounts** card at the top of the **Account Chain** tab. The card is backed by `GET /api/accounts/pending` (Go `GET /v1/signin` + the bulk queue) and polls every few seconds, so pending state is **never lost when you close the Add Account modal or refresh the page**. Each row offers:

- **Enter OTP / Verify** — re-attaches the verification modal to that `sessionId` (works after a full refresh).
- **Resend Code** — re-triggers Mozilla's 6-digit email / unblock email.
- **Cancel / Dismiss** — `DELETE /api/accounts/signin/:sessionId` or `DELETE /api/accounts/bulk/:id`.

### Three Rotation Strategies
- **Priority Waterfall *(Default)***: Routes through your top-priority account until it reaches **94%** (`47.0 GiB`), then hot-swaps to `#2 → #3 → #N` with drag-and-drop ordering.
- **Earliest Monthly Reset First**: Prioritizes healthy accounts whose 30-day Mozilla billing reset timestamp is closest so expiring quota is never wasted.
- **Balanced Load Slicing**: Rotates across healthy accounts in 1 GiB / 30-minute slices to distribute bandwidth evenly across your pool.
- **Last-Standing 100% Override & Auto-Heal**: If every standby account is exhausted, the last healthy account automatically overrides the soft threshold up to 100% rather than blackholing users, and exhausted accounts auto-recover the moment their monthly reset arrives.

---

## 📦 Zero-Reconfig `3x-ui` (`x-ui.db`) Migration

Moving from an existing `3x-ui` server? You **never** need to issue new links or subscriptions to your users:

1. Download `/etc/x-ui/x-ui.db` from your old VPS (`v2.x` embedded JSON schema and `v3.x` normalized `client_records` / `client_inbounds` schemas are both auto-detected).
2. Open **3x-ui DB Migration** in the FoxRouter Web Panel and upload `x-ui.db`.
3. Inspect the **Pre-Flight Readiness Matrix**:
   - Total inbounds, clients, preserved `up`/`down` traffic counters, `expiryTime`, and custom `subURI` / `subPath`.
   - Missing TLS certificate path mapper (e.g. `/root/cert/...`) and port collision detector.
   - Automatic Cloudflare Tunnel compatibility classification per inbound.
4. Select **Smart Merge** or **1:1 Clean Mirror**, choose your target Firefox Pool, and click **Execute Zero-Reconfig Import** (an automatic rollback snapshot is created before applying).
5. Switch your domain DNS or attach your Cloudflare Tunnel — every existing `v2rayNG`, `Shadowrocket`, `Streisand`, `Hiddify`, and `Clash Meta` user reconnects seamlessly.

---

## 🛡️ Cloudflare Tunnel & VPS IP Cloaking

| Transport / Protocol | Cloudflare Tunnel (`cloudflared`) | Cloudflare CDN Proxy (Orange Cloud) | Direct VPS / DNS-Only |
| :--- | :---: | :---: | :---: |
| **`VLESS` / `VMess` / `Trojan` + WebSocket (`WS`)** | ✅ **Supported (0 Open Ports)** | ✅ Supported | ✅ Supported |
| **`VLESS` + `XHTTP` (SplitHTTP)** | ✅ **Supported (0 Open Ports)** | ✅ Supported | ✅ Supported |
| **`VLESS` / `VMess` / `Trojan` + `HTTPUpgrade`** | ✅ **Supported (0 Open Ports)** | ✅ Supported | ✅ Supported |
| **`VLESS` / `VMess` / `Trojan` + `gRPC`** | ✅ **Supported (`http2Origin`)** | ✅ Supported | ✅ Supported |
| **`VLESS` + `XTLS-Vision-REALITY`** | ⚠️ Direct Required (Custom TLS) | ⚠️ DNS-Only | ✅ **Supported** |
| **`Hysteria2` / `TUIC v5` (QUIC UDP)** | ⚠️ Direct Required (Raw UDP) | ⚠️ DNS-Only / Spectrum | ✅ **Supported** |
| **`WireGuard` / `AmneziaWG` / `Shadowsocks` / `MTProto`** | ⚠️ Direct Required | ⚠️ DNS-Only | ✅ **Supported** |

When an inbound is exposed via **Cloudflare Tunnel**, FoxRouter automatically:
- Binds the internal Xray inbound to `127.0.0.1` HTTP loopback and provisions the Cloudflare Tunnel ingress + proxied `CNAME` via the Cloudflare v4 API.
- Rewrites all client share URIs, QR codes, Base64 subscriptions, and Clash/Mihomo YAML profiles to external `TLS :443` (`security=tls&sni=sub.yourdomain.com&alpn=h2,http/1.1&fp=firefox`).
- Multiplies subscription links across your configured **Clean Cloudflare Anycast IPs** for maximum ISP resilience.

### Domain works on IP but shows Cloudflare Error `1003` / `1033`?

`1003 — Direct IP access not allowed` means Cloudflare received a request whose `Host` is a raw IP (or a hostname with **no proxied DNS record**), and `1033` means the domain's proxied `CNAME` points at `<tunnel-id>.cfargotunnel.com` while **no healthy `cloudflared` connector** is attached to that tunnel. FoxRouter now handles both automatically:

| Symptom | Root cause | Automatic fix |
| :--- | :--- | :--- |
| Domain → `1003`, `http://<IP>:3000` works | DNS record is DNS-only (grey cloud) / points at the VPS IP without the orange cloud, so the browser falls back to raw-IP requests | **Save & Sync** deletes conflicting `A`/`AAAA`/`TXT` records on the hostname and creates a **proxied** record. In `cdn_origin_lock` mode it creates a **proxied `A` record (orange cloud) → VPS public IP**. |
| Domain → `1033`, tunnel silently offline | Proxied `CNAME` exists but **no connector** is attached to the tunnel (`/ready` reports 0 connections) | The panel image **guarantees `cloudflared`** (build fails fast, `.deb` fallback), re-attaches the saved tunnel on boot, and detects an already-healthy `foxrouter-cloudflared` container on `127.0.0.1:20241/ready` (no double-spawn). One click in the UI — **Start / Restart Tunnel Connector** — or `sudo foxrouter tunnel-start` on the VPS. |
| Domain → `502` (gateway) | A connector **is** attached but the origin it proxies is unreachable — published-port vs in-container port mismatch, or the panel isn't healthy yet | Ingress targets the **in-container** port (`3000`) by default, which is correct because the connector shares the panel's netns even when published on `8080`. If cloudflared runs on the **HOST**, set `FOXROUTER_TUNNEL_ORIGIN_PORT` to the published port. |
| Turning UFW on makes the domain break | UFW is not the cause: `cloudflared` is **egress-only**, so `default deny incoming` cannot block it | Tunnel-mode firewall script now only opens SSH and **never runs `ufw --force reset`**; the diagnostic card reports live `/ready` connections instead of guessing. |
| Domain on a CDN (orange cloud) returns `1003`/`522` | Origin served on a port Cloudflare **does not proxy** (e.g. `:3000`) | Cloudflare proxies only `80, 443, 8080, 8443, 2052, 2053, 2082, 2083, 2086, 2087, 2095, 2096`. Use `--panel-port 8080` (installer now defaults CDN mode to `8080`) or `sudo foxrouter expose-public <domain> 8080`. |

The **Cloudflare** tab now shows a live **Domain Troubleshooting (Error 1003 / 1033 / 502)** card driven by `GET /api/cloudflare/domain-diagnostics`. It lists each detected misconfiguration with its exact fix, shows a **`Tunnel ready · N conns (origin :3000)`** pill from `127.0.0.1:20241/ready`, and offers **Start / Restart Tunnel Connector** (`POST /api/cloudflare/tunnel/restart`) so a dead connector can be revived without SSH.

Note: **enabling UFW can never cause Error 1033 or 502** — the connector is egress-only. 1033 means "no connector attached"; 502 means "connector attached, origin unreachable".

---

## 🧭 Non-Web Port Fallback Policy

Mozilla's Fastly proxy relays strictly forward web ports (`TCP 80, 443, 8080, 8443` and `UDP 80, 443, 3478, 8080, 8443, 49152–65534`). For non-web traffic (e.g., SSH `:22`, SMTP, custom game TCP ports), choose your exact Xray routing behavior in one click:

1. **Strict Privacy Block *(Default)***: Drops non-web ports via `block-blackhole` — guarantees **zero VPS IP leakage** under any circumstance.
2. **Direct VPS Fallback**: Routes web ports through Firefox VPN (`50 GiB × N` free egress) and non-web ports directly via the VPS interface.
3. **Cloudflare WARP / Custom SOCKS5 Fallback**: Routes non-web ports through a local `wireproxy` WARP endpoint (`127.0.0.1:40000`) or secondary SOCKS5 server so every port stays IP-masked.

> **Built-in SSRF Protection:** Regardless of fallback mode, Rule `#1` in the Xray routing compiler and the Panel Connection Tester **unconditionally blocks** `geoip:private`, `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, and `fc00::/7` so neither V2Ray clients nor diagnostic probes can ever touch loopback control ports.

---

## 📂 Repository Structure

```text
FirefoxProxyRouter/
├── apps/
│   ├── server/                 # Fastify 5 TypeScript control plane, SQLite/Drizzle vault,
│   │                           # Wise-Switcher, Xray compiler, x-ui.db parser & CF Tunnel API
│   └── web/                    # React 19 + Tailwind v4 + Framer Motion + Recharts SPA
├── packages/
│   ├── firefox-core/           # Custom 100% TUN-free Go Firefox VPN multi-port SOCKS5 daemon
│   └── shared/                 # Shared Zod schemas & TypeScript contracts (@foxrouter/shared)
├── deploy/
│   ├── Dockerfile.firefox-core # Static Go container (UID 10001, cap_drop: ALL, zero TUN)
│   ├── Dockerfile.panel        # Node 22 Slim control plane + compiled SPA (UID 10002)
│   ├── docker-compose.yml      # Hardened 4-service stack sharing isolated loopback
│   ├── install.sh              # Ubuntu 22.04 / 24.04 installer (BBR, UFW stealth, secrets)
│   ├── delete.sh               # Complete uninstall (containers, volumes, images, UFW)
│   ├── uninstall.sh            # Alias wrapper for delete.sh
│   └── foxrouter.sh            # `sudo foxrouter` management CLI & TUI
└── .env.example                # Documented production environment configuration
```

---

## 💻 Local Development & Testing

### Prerequisites
- **Node.js** `>= 22.0.0` & `npm`
- **Go** `>= 1.24` *(optional if only hacking on the TypeScript server / React web panel; `packages/firefox-core/vendor` is vendored for offline builds)*

### Build & Run Preview Mode Locally

```bash
# 1. Install dependencies & build shared contracts + server + web SPA
npm ci
npm run build

# 2. Launch the unified panel & API with deterministic demo simulation enabled
HOST=127.0.0.1 PORT=3000 \
  FOXROUTER_ADMIN_USER=admin \
  FOXROUTER_ADMIN_PASSWORD=foxrouter-demo \
  FOXROUTER_CORE_SIMULATION=1 \
  THREEXUI_SIMULATION=1 \
  CLOUDFLARE_SIMULATION=1 \
  FOXROUTER_DEMO_SEED=1 \
  node apps/server/dist/index.js
```

Open `http://127.0.0.1:3000` and sign in with `admin` / `foxrouter-demo`.

### Run the Automated Test Suites

```bash
# Typecheck all workspaces (@foxrouter/shared, @foxrouter/server, @foxrouter/web)
npm run typecheck

# Run Vitest unit & integration suites (Vault, Wise-Switcher, Xray Compiler,
# x-ui.db v2/v3 Importer, Cloudflare Stealth, Connection Tester, Docker/UFW Hardening)
npm test

# Run all 14 Go package test suites & compile static TUN-free `dist/foxrouter-core`
npm run test:firefox-core
npm run build:firefox-core
```

---

## 🤝 Contributing & Security

- Please read [**CONTRIBUTING.md**](./CONTRIBUTING.md) before opening a pull request and follow our [**Code of Conduct**](./CODE_OF_CONDUCT.md).
- Found a security, SSRF, or IP-leak vulnerability? Please follow [**SECURITY.md**](./SECURITY.md) for responsible disclosure.

---

## 📜 License & Acknowledgements

Licensed under the **GNU General Public License v3.0 (`GPL-3.0-only`)** — see [**LICENSE**](./LICENSE) for full text.

- **`packages/firefox-core`** is adapted from [`armanlife/arman-vpn-client`](https://github.com/armanlife/arman-vpn-client) (GPL-3.0), refactored into a headless, multi-listener, zero-TUN server daemon for Linux VPS routing safety.
- Multi-protocol inbound orchestration & SQLite migration schemas are designed for seamless interoperability with [`MHSanaei/3x-ui`](https://github.com/MHSanaei/3x-ui) and [`XTLS/Xray-core`](https://github.com/XTLS/Xray-core).
