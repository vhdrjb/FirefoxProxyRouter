# Security Policy

`FirefoxProxyRouter` is designed to protect Ubuntu VPS origin IP addresses, isolate host network routing tables, and store Mozilla/Cloudflare/V2Ray credentials encrypted at rest. We take security vulnerabilities — especially **origin IP leaks**, **SSRF/loopback bypasses**, **authentication bypasses**, and **container privilege escalations** — very seriously.

---

## Supported Versions

| Version | Supported |
| :--- | :---: |
| `0.4.x` (`main` / latest release) | ✅ Yes |
| `< 0.4.0` | ❌ Upgrade to latest |

---

## Core Security Invariants

Any violation of the invariants below is treated as a **High** or **Critical** severity vulnerability:

1. **Zero-TUN & Host Route Isolation (`packages/firefox-core`)**:
   - `foxrouter-core` must never open `/dev/net/tun`, invoke `ip route`/`netlink`, require `CAP_NET_ADMIN`, or bind proxy/control sockets to non-loopback interfaces unless explicitly configured.
2. **Unconditional SSRF & Bogon Blocking**:
   - Both the compiled Xray routing configuration (`apps/server/src/engine/xray-routing-compiler.ts`) and the built-in Connection Tester (`apps/server/src/engine/connection-tester.ts`) must block RFC1918, loopback (`127.0.0.0/8`, `::1/128`), link-local metadata (`169.254.0.0/16`), and IPv6 ULA (`fc00::/7`) before any egress rule.
3. **Origin VPS IP Stealth**:
   - In `strict_block` Non-Web Port mode, ports refused by Mozilla Fastly relays must never fall back to direct VPS egress silently.
   - In `tunnel` UFW stealth mode, `deploy/install.sh` must bind the panel and tunnel-backed inbounds strictly to `127.0.0.1`.
4. **Encrypted Credential Vault**:
   - FxA tokens, bulk account passwords, Cloudflare API tokens, and internal SOCKS5 credentials must be encrypted at rest using AES-256-GCM (`apps/server/src/security/vault.ts`) and never written in plaintext logs or API error payloads.

---

## Reporting a Vulnerability

**Please do NOT open a public GitHub issue for undisclosed security vulnerabilities.**

Instead, report vulnerabilities privately via one of the following channels:

1. **GitHub Private Vulnerability Reporting** *(Preferred)*:
   Navigate to the repository's **Security** tab → **Advisories** → **Report a vulnerability** (`https://github.com/vhdrjb/FirefoxProxyRouter/security/advisories/new`).
2. **Include in Your Report**:
   - Affected component (`packages/firefox-core`, `apps/server`, `apps/web`, or `deploy/`).
   - Minimal reproduction steps, configuration, or proof-of-concept request.
   - Potential impact (e.g., origin IP exposure, loopback SSRF, auth bypass).

### Response Timeline

- **Acknowledgement**: Within **48 hours** of submission.
- **Triage & Severity Assessment**: Within **5 business days**.
- **Fix & Coordinated Disclosure**: Critical/High patches are prioritized immediately and credited in the release advisory unless anonymity is requested.
