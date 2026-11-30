# Contributing to `FirefoxProxyRouter`

Thank you for your interest in contributing to **FirefoxProxyRouter**! Whether you are fixing a bug, adding a new V2Ray transport helper, improving uTLS censorship-bypass resilience, or polishing the Aurora React UI, contributions are welcome.

By participating in this project, you agree to abide by our [**Code of Conduct**](./CODE_OF_CONDUCT.md).

---

## Architecture Guardrails (Read First)

Before submitting changes, keep these core architectural rules intact:

1. **Never Introduce TUN / Host Routing Code into `packages/firefox-core`**:
   - `foxrouter-core` is intentionally a pure-userspace loopback SOCKS5/HTTP daemon (`127.0.0.1:10810..10899`) running with `cap_drop: ["ALL"]`. Do not add `/dev/net/tun`, `NET_ADMIN`, `iptables`, or OS routing table mutations to the Go core.
2. **Preserve SSRF & Loopback Protection**:
   - Any new outbound routing rule or diagnostic probe must keep private/loopback/bogon ranges (`127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `169.254.0.0/16`, `::1`, `fc00::/7`) blocked ahead of proxy or direct outbounds.
3. **Simulation Parity for Smooth Local DX & CI**:
   - Features touching `FirefoxCoreBridge`, `ThreeXUiBridge`, or `CloudflareApiService` should work both against live Ubuntu daemons and in deterministic simulation mode (`FOXROUTER_CORE_SIMULATION=1`) so tests and browser previews run without external credentials.
4. **Shared Type Safety**:
   - Request/response contracts shared between `apps/server` and `apps/web` belong in `packages/shared` using **Zod** schemas.

---

## Development Setup

### 1. Prerequisites
- **Node.js** `>= 22.0.0` & `npm`
- **Go** `>= 1.24` *(when modifying `packages/firefox-core`)*
- Build tools for `better-sqlite3` (`python3`, `make`, `g++` on Linux/macOS)

### 2. Install & Build

```bash
git clone https://github.com/vhdrjb/FirefoxProxyRouter.git
cd FirefoxProxyRouter

npm ci
npm run build
```

### 3. Run in Local Simulation / Preview Mode

```bash
HOST=127.0.0.1 PORT=3000 \
  FOXROUTER_ADMIN_USER=admin \
  FOXROUTER_ADMIN_PASSWORD=foxrouter-demo \
  FOXROUTER_CORE_SIMULATION=1 \
  THREEXUI_SIMULATION=1 \
  CLOUDFLARE_SIMULATION=1 \
  FOXROUTER_DEMO_SEED=1 \
  node apps/server/dist/index.js
```

Visit `http://127.0.0.1:3000` (`admin` / `foxrouter-demo`).

---

## Pre-PR Verification Checklist

Before opening a Pull Request, ensure all checks pass locally:

```bash
# 1. Strict TypeScript check across shared, server, and web workspaces
npm run typecheck

# 2. Server & shared Vitest unit + integration tests
npm test

# 3. Production SPA + Server bundle build
npm run build

# 4. Go core unit tests & static binary build (if touching packages/firefox-core)
npm run test:firefox-core
npm run build:firefox-core

# 5. Bash syntax & dry-run verification (if touching deploy/*.sh)
bash -n deploy/install.sh && bash -n deploy/foxrouter.sh
```

---

## Commit & Pull Request Guidelines

- Use clear, imperative commit subjects (`feat(web): ...`, `fix(core): ...`, `security(xray): ...`, `docs: ...`).
- Include unit or integration tests in `apps/server/src/*.test.ts` or `packages/firefox-core/internal/**/*_test.go` for new behavior.
- Never commit `.env` files, SQLite databases (`*.db`), TLS private keys, or real Firefox/Cloudflare tokens.

---

## License

By contributing to `FirefoxProxyRouter`, you agree that your contributions will be licensed under the [**GNU General Public License v3.0 (`GPL-3.0-only`)**](./LICENSE).
