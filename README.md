<div align="center">

# 🦊 FirefoxProxyRouter (`FoxRouter Aurora`)

**Turn multiple 50 GiB Mozilla Firefox VPN accounts into a high-speed Ubuntu VPS Proxy Router — powered by a TUN-free Go core, native Xray and sing-box inbound engines, `x-ui.db` migration tooling, and direct DNS-only access to the VPS. FoxRouter does not require the 3x-ui service/API.**

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-orange.svg)](./LICENSE)
[![Ubuntu](https://img.shields.io/badge/Ubuntu-22.04%20%7C%2024.04%20LTS-E95420?logo=ubuntu&logoColor=white)](./deploy/install.sh)
[![Go](https://img.shields.io/badge/Go-1.24%20TUN--Free%20Core-00ADD8?logo=go&logoColor=white)](./packages/firefox-core)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8%20Strict-3178C6?logo=typescript&logoColor=white)](./apps/server)
[![React](https://img.shields.io/badge/React%2019-Aurora%20Web%20Panel-61DAFB?logo=react&logoColor=black)](./apps/web)
[![Direct DNS](https://img.shields.io/badge/Domain-Direct%20DNS%20to%20VPS-F38020?logo=cloudflare&logoColor=white)](#-direct-domain-dns)

[Why FoxRouter?](#-why-firefoxproxyrouter) •
[Architecture](#-system-architecture) •
[1-Minute Ubuntu Install](#-1-minute-ubuntu-2204--2404-install) •
[Zero-Reconfig `3x-ui` Migration](#-zero-reconfig-3x-ui-x-uidb-migration) •
[Direct Domain DNS](#-direct-domain-dns) •
[Protocol Matrix](#-protocol--transport-matrix) •
[Development](#-local-development--testing)

</div>

---

## ✨ Why `FirefoxProxyRouter`?

Running desktop VPN clients on a Linux VPS breaks SSH and hijacks incoming proxy sockets because TUN interfaces overwrite system routing tables. Meanwhile, individual Mozilla Firefox VPN accounts have a **50 GiB/month** bandwidth cap and Fastly relays only forward web-port traffic.

**`FirefoxProxyRouter` solves every piece of this puzzle in one cohesive Ubuntu appliance:**

- 🔒 **Zero-TUN Host Route Safety (`packages/firefox-core`)** — Custom static Go daemon (`CGO_ENABLED=0`, `cap_drop: ["ALL"]`, unprivileged `UID 10001`) with **100% of TUN, netlink, WFP, and OS-routing code stripped out**. Listens strictly on authenticated loopback SOCKS5/HTTP ports (`127.0.0.1:10810..10899`), mathematically guaranteeing your Ubuntu SSH and incoming V2Ray sockets are never hijacked.
- 🔄 **Zero-Drop Wise Account Switcher** — Chain `N` × 50 GiB Firefox accounts (`10 accounts = 500 GiB/mo`). By default, hot-swaps upstream Fastly `UpdateToken` credentials only when an account reaches its quota; proactive soft-threshold rotation is optional, and stream switching is designed to avoid dropping active TCP/UDP streams.
- 📦 **Native `x-ui.db` Migration** — Upload an existing `/etc/x-ui/x-ui.db` (**v2.x** or **v3.x**) to import supported inbound and client settings, credentials, subscription IDs, and saved traffic counters. The importer validates runtime support instead of silently dropping protocols. WireGuard/AmneziaWG remain excluded to keep the install TUN-free; MTProto is not yet implemented.
- 🌐 **Direct DNS Domain Access** — Point DNS-only `A` records directly at the VPS public IPv4. Client links use the real VPS hostname/IP and inbound port; the VPS IP is intentionally public, and no Tunnel, orange-cloud proxy, or stealth layer is used.
- 🧪 **Live Destination Connection Tester** — Built-in diagnostic probe inside the web panel to test any URL, domain, IP, or `host:port` through any Firefox SOCKS5 pool, inspecting SSRF bogon rules, Xray port routing, TLS 1.3 negotiation, exit IP/country, and hop-by-hop latency.
- 🎨 **Aurora Real-Time Web Control Center** — React 19 + Tailwind CSS v4 + Framer Motion + Recharts glassmorphic dashboard with live animated packet-flow topology, drag-and-drop account chains, QR codes, and real-time SSE telemetry.

---

## 🏗️ System Architecture

```text
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │  Client Apps: v2rayNG · Shadowrocket · Streisand · Hiddify · Mihomo         │
  └──────────────────────────────────────┬───────────────────────────────────────┘
                                         │
          DNS-only A record -> VPS public IPv4 (no Tunnel / no orange-cloud proxy)
                                         │
                                         ▼
  ┌──────────────────────────────────────────────┐
  │ VPS Panel + Direct V2Ray Inbound Ports       │
  └──────────────────────┬───────────────────────┘
                         │
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │ FoxRouter Native Inbound Engines: Xray-core + sing-box                      │
  │  ├─ VLESS / VMess / Trojan / Shadowsocks / HTTP / tunnel -> Xray             │
  │  ├─ Hysteria2 / TUIC / mixed SOCKS+HTTP -> sing-box                         │
  │  └─ TUN-free host networking; no 3x-ui service or API                        │
  └──────────────────────────────────────┬───────────────────────────────────────┘
                                         │ 127.0.0.1:10810..1081N (RFC 1929 SOCKS5)
                                         ▼
  ┌──────────────────────────────────────────────────────────────────────────────┐
  │ Custom Go `foxrouter-core` (`packages/firefox-core` — Zero TUN, UID 10001)   │
  │  ├─ uTLS Firefox 160 Fingerprint + DoH ECH + ClientHello DPI Fragmentation   │
  │  ├─ Multi-Pool Country Pinning (e.g. :10810 Auto, :10811 DE, :10812 US)      │
  │  └─ Wise-Switcher (`Capacity Exhausted` | `Waterfall` | `Earliest Reset` | `Balanced`) │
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

**Install with direct VPS access (default):**

```bash
sudo bash deploy/install.sh --firewall-profile standard --panel-port 3000 --ssh-port 22
```

The installer runs FoxRouter and its native Xray/sing-box processes on the VPS host network so provisioned inbound ports can be reached directly; the 3x-ui service/API is not installed. The panel itself binds only to loopback, and the bundled Nginx reverse proxy forwards HTTP on port 80 to the private panel port. It preserves SSH port 22 by default; pass your actual SSH port with `--ssh-port` if changed. Open `http://<VPS_PUBLIC_IP>/` or `http://panel.example.com/` after pointing DNS at the VPS. The panel upstream port (3000 by default) is not exposed by the firewall.

### Point a domain directly at the VPS

Create a Cloudflare DNS-only (`proxied: false`, grey-cloud) **A** record pointing to the VPS public IPv4. The web panel's **Cloudflare / DNS** tab can sync DNS-only records when given an API token with Zone:Read and DNS:Edit permissions. CLI alternative:

```bash
sudo foxrouter cloudflare-dns \
  --domain "yourdomain.com" \
  --panel-hostname "panel.yourdomain.com" \
  --sub-hostname "sub.yourdomain.com"
```

The CLI prompts for the token without echoing it. Direct-DNS mode exposes the VPS IP by design; use an HTTPS reverse proxy you operate separately if the panel needs TLS. Do not point the domain at a Tunnel hostname.

### What `install.sh` Configures Automatically
1. **Kernel Network Tuning**: Enables TCP BBR and `fq` qdisc with expanded UDP socket buffers.
2. **Cryptographic Vault Bootstrap**: Generates random keys for the AES-256-GCM vault, internal authentication, SOCKS password, and initial admin credentials.
3. **Direct VPS firewall**: Opens HTTP port 80 for Nginx, HTTPS/UDP 443 for V2Ray, and the configured SSH port. The app upstream stays bound to loopback. Open any additional custom inbound ports with UFW as needed; FoxRouter's firewall setup preserves existing custom allow rules and does not reset UFW. No Cloudflare CIDR allowlists or Tunnel services are installed.
4. **Restricted-Network Auto-Fallback**: Falls back to Ubuntu Docker packages and registry mirrors if upstream install endpoints are unavailable.

### `foxrouter` Server Management CLI

```bash
sudo foxrouter                        # Interactive operator menu
sudo foxrouter status                 # Container health and API status
sudo foxrouter credentials            # Panel URL and admin credentials
sudo foxrouter expose-public panel.example.com # Nginx URL without :3000
sudo foxrouter cloudflare-dns         # Sync DNS-only A records to the VPS public IPv4
sudo foxrouter firewall-mode standard # Direct VPS profile (SSH preserved)
sudo foxrouter logs                   # Tail unified service logs
sudo foxrouter reset-password         # Rotate panel admin password
sudo foxrouter backup                 # Snapshot SQLite DBs, certs & Firefox tokens
sudo foxrouter delete --yes           # Remove FoxRouter (SSH is preserved)
```

### 🗑️ Complete Delete / Uninstall

Three equivalent entry points, all delegating to `deploy/delete.sh`:

```bash
sudo bash deploy/install.sh --delete            # or --uninstall / --purge
sudo bash deploy/delete.sh --dry-run            # preview every step without changing anything
sudo foxrouter delete --yes                     # CLI (also `foxrouter uninstall --purge --yes`)
```

It removes **containers** (`foxrouter-panel`, `foxrouter-nginx`, `foxrouter-firefox-core`, `foxrouter-xui`, legacy `foxrouter-cloudflared`), **named volumes** (`panel_data`, `firefox_core_data`, `xui_db`, `xui_certs`), **built images**, `/opt/foxrouter`, `/usr/local/bin/foxrouter`, `/etc/sysctl.d/99-foxrouter-bbr.conf`, and **FoxRouter UFW rules** — while re-asserting `ufw allow <SSH_PORT>/tcp` before and after cleanup so SSH is never lost.

| Flag | Effect |
| :--- | :--- |
| `-y` / `--yes` | Skip the `delete` confirmation prompt (automation / cloud-init) |
| `--dry-run` | Print every command that would run; change nothing |
| `--keep-volumes` | Preserve FoxRouter panel state and Firefox Core account data (plus any leftover legacy volumes) |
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
- **Capacity Exhausted Only *(Default)***: Keeps using the active account until its full quota is exhausted, then hot-swaps to the next healthy account. Select **Priority Waterfall** for proactive soft-threshold switching and drag-and-drop priority order.
- **Earliest Monthly Reset First**: Prioritizes healthy accounts whose 30-day Mozilla billing reset timestamp is closest so expiring quota is never wasted.
- **Balanced Load Slicing**: Rotates across healthy accounts in 1 GiB / 30-minute slices to distribute bandwidth evenly across your pool.
- **Last-Standing 100% Override & Auto-Heal**: If every standby account is exhausted, the last healthy account automatically overrides the soft threshold up to 100% rather than blackholing users, and exhausted accounts auto-recover the moment their monthly reset arrives.

---

## 📦 Zero-Reconfig `3x-ui` (`x-ui.db`) Migration

Moving from an existing `3x-ui` server? Export `/etc/x-ui/x-ui.db` from the old VPS and upload it to FoxRouter. The database importer works without running 3x-ui on the new server. Only protocols accepted by the installed native engines are migrated; unsupported entries are flagged rather than skipped.

1. Download `/etc/x-ui/x-ui.db` from your old VPS (`v2.x` embedded JSON schema and `v3.x` normalized `client_records` / `client_inbounds` schemas are both auto-detected).
2. Open **3x-ui DB Migration** in the FoxRouter Web Panel and upload `x-ui.db`.
3. Inspect the **Pre-Flight Readiness Matrix**:
   - Total inbounds, clients, preserved `up`/`down` traffic counters, `expiryTime`, and custom `subURI` / `subPath`.
   - Missing TLS certificate path mapper (e.g. `/root/cert/...`) and port collision detector.
   - Inbound ports and direct connection requirements.
4. Select **Smart Merge** or **1:1 Clean Mirror**, choose your target Firefox Pool, and click **Execute Zero-Reconfig Import** (an automatic rollback snapshot is created before applying).
5. Point DNS-only A records to the VPS public IP. Supported client profiles retain their imported credentials and ports; certificate paths may need remapping to files on the new host.

**Current native-runtime limits:** WireGuard and AmneziaWG are intentionally not offered (no TUN/NET_ADMIN). MTProto is not implemented. Xray user traffic counters and live online state are collected from Xray's loopback-only local API; Xray per-client quotas are enforced from those counters, and expiry is enforced by removing expired users from the generated config. The current upstream sing-box binary does not include per-user V2Ray stats, so per-client byte quotas are rejected and live per-user usage/online statistics are not yet available for sing-box inbounds (Hysteria2, TUIC, mixed).

---

## 🌐 Direct Domain DNS

FoxRouter no longer provides or runs Cloudflare Tunnel or Cloudflare proxying. For domain access, create DNS-only `A` records for your panel and subscription hostnames that point directly to the VPS public IPv4. Keep the Cloudflare proxy disabled (grey cloud). FoxRouter can sync these records using a Cloudflare API token with Zone:Read and DNS:Edit permissions.

The **Cloudflare / DNS** panel displays the detected VPS IPv4, hostname configuration, API token status, and domain diagnostics. The direct-DNS setup intentionally exposes the VPS address. The bundled Nginx reverse proxy serves the panel over HTTP on port 80 and forwards to the private `127.0.0.1:3000` upstream (or your configured panel port), so the URL needs no port suffix. HTTP is not encrypted; configure TLS in a separately managed reverse proxy before sending admin credentials over untrusted networks. Do not proxy the panel through Cloudflare or configure a Tunnel target.

Client links are generated from the public host and each inbound's actual listening port. The production stack shares the host network namespace so direct inbound listeners can bind on the VPS; UFW blocks ports unless allowed. Allow each inbound's configured TCP/UDP port (for example, `sudo ufw allow 8443/tcp`) and preserve your SSH port (22 by default). REALITY, UDP-based protocols, and other transports connect directly to those VPS ports; DNS itself does not proxy or cloak connections.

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
│   │                           # Wise-Switcher, Xray compiler, x-ui.db parser & DNS API
│   └── web/                    # React 19 + Tailwind v4 + Framer Motion + Recharts SPA
├── packages/
│   ├── firefox-core/           # Custom 100% TUN-free Go Firefox VPN multi-port SOCKS5 daemon
│   └── shared/                 # Shared Zod schemas & TypeScript contracts (@foxrouter/shared)
├── deploy/
│   ├── Dockerfile.firefox-core # Static Go container (UID 10001, cap_drop: ALL, zero TUN)
│   ├── Dockerfile.panel        # Node 22 Slim control plane + compiled SPA (UID 10002)
│   ├── docker-compose.yml      # Hardened direct-access stack with isolated internal services
│   ├── install.sh              # Ubuntu 22.04 / 24.04 installer (BBR, direct UFW, secrets)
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
# x-ui.db v2/v3 Importer, Direct DNS, Connection Tester, Docker/UFW Hardening)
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
