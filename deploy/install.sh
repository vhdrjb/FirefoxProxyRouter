#!/usr/bin/env bash
# ==============================================================================
# FirefoxProxyRouter — One-Line Ubuntu 22.04 / 24.04 LTS Production Installer
#
# Combines:
#  - Custom TUN-Free Go Firefox Core (127.0.0.1:10810..1081N, uTLS + Wise-Switching)
#  - Headless 3x-ui Multi-Protocol V2Ray Engine + Zero-Reconfig x-ui.db Importer
#  - Automatic Cloudflare Subdomain + Tunnel Provisioner & VPS IP Cloaking
#  - Direct Public IP / Domain Mode (`standard`) + `foxrouter` Management CLI
#
# Supports:
#  - Interactive Ubuntu Server TTY install (Cloudflare Auto-Subdomain or Public IP)
#  - Non-interactive CLI / cloud-init (`FOXROUTER_NONINTERACTIVE=1`)
#  - Safe verification dry-run (`FOXROUTER_DRY_RUN=1 --output-dir <path>`)
#  - Restricted-network resilient Docker install & Registry Mirror auto-fallback
# ==============================================================================

set -euo pipefail

APP_NAME="FirefoxProxyRouter"
INSTALL_DIR="${FOXROUTER_INSTALL_DIR:-/opt/foxrouter}"
FIREWALL_PROFILE="${FOXROUTER_FIREWALL_PROFILE:-tunnel}" # tunnel | cdn_origin_lock | standard
PANEL_PORT="${FOXROUTER_PANEL_PORT:-3000}"
SSH_PORT="${FOXROUTER_SSH_PORT:-22}"
DRY_RUN="${FOXROUTER_DRY_RUN:-0}"
NONINTERACTIVE="${FOXROUTER_NONINTERACTIVE:-0}"
OUTPUT_DIR=""
DELETE_MODE="${FOXROUTER_DELETE:-0}"
DELETE_ASSUME_YES="${FOXROUTER_DELETE_YES:-0}"
KEEP_VOLUMES="${FOXROUTER_KEEP_VOLUMES:-0}"
KEEP_IMAGES="${FOXROUTER_KEEP_IMAGES:-0}"

CF_API_TOKEN="${FOXROUTER_CF_API_TOKEN:-}"
CF_ROOT_DOMAIN="${FOXROUTER_CF_DOMAIN:-}"
CF_PANEL_SUBDOMAIN="${FOXROUTER_CF_PANEL_SUBDOMAIN:-panel}"
CF_SUB_SUBDOMAIN="${FOXROUTER_CF_SUB_SUBDOMAIN:-sub}"
CF_TUNNEL_NAME="${FOXROUTER_CF_TUNNEL_NAME:-foxrouter-$(hostname -s 2>/dev/null || echo vps)}"
CF_TUNNEL_TOKEN="${FOXROUTER_CF_TUNNEL_TOKEN:-}"
CF_ACCOUNT_ID="${FOXROUTER_CF_ACCOUNT_ID:-}"
CF_ZONE_ID="${FOXROUTER_CF_ZONE_ID:-}"
PUBLIC_HOST_OVERRIDE="${FOXROUTER_PUBLIC_HOST:-}"

CLOUDFLARE_IPV4_CIDRS=(
  "173.245.48.0/20" "103.21.244.0/22" "103.22.200.0/22" "103.31.4.0/22"
  "141.101.64.0/18" "108.162.192.0/18" "190.93.240.0/20" "188.114.96.0/20"
  "197.234.240.0/22" "198.41.128.0/17" "162.158.0.0/15" "104.16.0.0/13"
  "104.24.0.0/14" "172.64.0.0/13" "131.0.72.0/22"
)

CLOUDFLARE_IPV6_CIDRS=(
  "2400:cb00::/32" "2606:4700::/32" "2803:f800::/32" "2405:b500::/32"
  "2405:8100::/32" "2a06:98c0::/29" "2c0f:f248::/32"
)

usage() {
  cat <<EOF
Usage: sudo bash install.sh [options]

Options:
  --firewall-profile <tunnel|cdn_origin_lock|standard>  Firewall & panel exposure profile (default: tunnel)
  --panel-port <port>                                   Local/public panel port (default: 3000)
  --ssh-port <port>                                     SSH port to preserve in UFW (default: 22)
  --cf-api-token <token>                                Cloudflare API Token (Zone:Read, DNS:Edit, Tunnel:Edit)
  --cf-domain <domain.com>                              Cloudflare root domain for automatic subdomain setup
  --cf-panel-subdomain <sub|fqdn>                       Panel subdomain prefix or FQDN (default: panel -> panel.<domain>)
  --cf-sub-subdomain <sub|fqdn>                         Subscription subdomain prefix or FQDN (default: sub -> sub.<domain>)
  --cf-tunnel-name <name>                               Cloudflare named tunnel identifier
  --cf-tunnel-token <eyJh...>                           Existing standalone cloudflared token (if not using --cf-api-token)
  --cf-account-id <id>                                  Optional Cloudflare Account ID (auto-detected if omitted)
  --cf-zone-id <id>                                     Optional Cloudflare Zone ID (auto-detected if omitted)
  --public-host <ip-or-domain>                          Public IP or domain for direct access / client links
  --dry-run                                             Generate configs into --output-dir without root mutations
  --output-dir <dir>                                    Target directory for --dry-run output
  --install-dir <dir>                                   Installation directory (default: /opt/foxrouter)
  --delete, --uninstall, --purge                        Completely remove FoxRouter (containers, volumes, images,
                                                        ${INSTALL_DIR}, CLI, sysctl tuning, UFW rules; SSH kept)
  -y, --yes                                             Skip the delete confirmation prompt
  --keep-volumes                                        With --delete: preserve account/db volumes
  --keep-images                                         With --delete: preserve Docker images
  -h, --help                                            Show this help text

To delete an existing installation:
  sudo bash deploy/install.sh --delete
  sudo bash deploy/install.sh --uninstall --yes
  sudo bash deploy/delete.sh --dry-run
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --firewall-profile)
      FIREWALL_PROFILE="$2"
      shift 2
      ;;
    --panel-port)
      PANEL_PORT="$2"
      shift 2
      ;;
    --ssh-port)
      SSH_PORT="$2"
      shift 2
      ;;
    --cf-api-token)
      CF_API_TOKEN="$2"
      shift 2
      ;;
    --cf-domain)
      CF_ROOT_DOMAIN="$2"
      shift 2
      ;;
    --cf-panel-subdomain)
      CF_PANEL_SUBDOMAIN="$2"
      shift 2
      ;;
    --cf-sub-subdomain)
      CF_SUB_SUBDOMAIN="$2"
      shift 2
      ;;
    --cf-tunnel-name)
      CF_TUNNEL_NAME="$2"
      shift 2
      ;;
    --cf-tunnel-token)
      CF_TUNNEL_TOKEN="$2"
      shift 2
      ;;
    --cf-account-id)
      CF_ACCOUNT_ID="$2"
      shift 2
      ;;
    --cf-zone-id)
      CF_ZONE_ID="$2"
      shift 2
      ;;
    --public-host)
      PUBLIC_HOST_OVERRIDE="$2"
      shift 2
      ;;
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    --output-dir)
      OUTPUT_DIR="$2"
      shift 2
      ;;
    --install-dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --delete|--uninstall|--purge|--remove)
      DELETE_MODE="1"
      shift
      ;;
    -y|--yes)
      DELETE_ASSUME_YES="1"
      shift
      ;;
    --keep-volumes)
      KEEP_VOLUMES="1"
      shift
      ;;
    --keep-images)
      KEEP_IMAGES="1"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
done

gen_hex() {
  local bytes="$1"
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "$bytes"
  else
    head -c "$bytes" /dev/urandom | od -An -tx1 | tr -d ' \n'
  fi
}

detect_public_ip() {
  local ip=""
  for url in "https://api.ipify.org" "https://ifconfig.me/ip" "https://icanhazip.com"; do
    ip="$(curl -4 -fsSL --max-time 4 "$url" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "$ip" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      echo "$ip"
      return 0
    fi
  done
  ip="$(hostname -I 2>/dev/null | awk '{print $1}' || true)"
  echo "$ip"
}

normalize_fqdn() {
  local sub="$1"
  local root="$2"
  sub="$(echo "$sub" | tr '[:upper:]' '[:lower:]' | sed -E 's|^https?://||; s|/.*$||; s/[[:space:]]+//g')"
  root="$(echo "$root" | tr '[:upper:]' '[:lower:]' | sed -E 's|^https?://||; s|/.*$||; s/[[:space:]]+//g')"
  if [[ -z "$sub" ]]; then
    echo "$root"
  elif [[ "$sub" == *"."* ]]; then
    echo "$sub"
  elif [[ -n "$root" ]]; then
    echo "${sub}.${root}"
  else
    echo "$sub"
  fi
}

render_sysctl_bbr_conf() {
  cat <<'EOF'
# FoxRouter — High-Throughput TCP BBR + QUIC/HTTP3 UDP Socket Buffer Tuning
net.core.default_qdisc = fq
net.ipv4.tcp_congestion_control = bbr
net.core.rmem_max = 33554432
net.core.wmem_max = 33554432
net.core.rmem_default = 2097152
net.core.wmem_default = 2097152
net.ipv4.tcp_fastopen = 3
net.ipv4.ip_local_port_range = 10240 65535
EOF
}

render_env_file() {
  local bind_host="127.0.0.1"
  if [[ "$FIREWALL_PROFILE" == "standard" || "$FIREWALL_PROFILE" == "cdn_origin_lock" ]]; then
    bind_host="0.0.0.0"
  fi

  local master_key
  local admin_pass
  local internal_token
  local socks_pass
  local xui_pass

  master_key="$(gen_hex 32)"
  admin_pass="$(gen_hex 10)"
  internal_token="$(gen_hex 24)"
  socks_pass="$(gen_hex 18)"
  xui_pass="$(gen_hex 16)"

  cat <<EOF
FOXROUTER_BIND_HOST=${bind_host}
FOXROUTER_PANEL_PORT=${PANEL_PORT}
FOXROUTER_PUBLIC_HOST=${PUBLIC_HOST_OVERRIDE}
FOXROUTER_MASTER_KEY=${master_key}
FOXROUTER_ADMIN_USER=admin
FOXROUTER_ADMIN_PASSWORD=${admin_pass}
FOXROUTER_INTERNAL_TOKEN=${internal_token}
FOXROUTER_SOCKS_PASSWORD=${socks_pass}
THREEXUI_USERNAME=admin
THREEXUI_PASSWORD=${xui_pass}
CLOUDFLARE_TUNNEL_TOKEN=${CF_TUNNEL_TOKEN}
CLOUDFLARED_PROTOCOL=http2
EOF
}

update_env_var() {
  local file="$1"
  local key="$2"
  local val="$3"
  if grep -q "^${key}=" "$file"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$file"
  else
    echo "${key}=${val}" >> "$file"
  fi
}

render_ufw_plan() {
  echo "#!/usr/bin/env bash"
  echo "set -euo pipefail"
  echo "ufw --force reset"
  echo "ufw default deny incoming"
  echo "ufw default allow outgoing"
  echo "ufw allow ${SSH_PORT}/tcp comment 'FoxRouter SSH'"

  case "$FIREWALL_PROFILE" in
    tunnel)
      echo "# Profile: Cloudflare Tunnel Dark Mode (0 open public web/V2Ray ports)"
      ;;
    cdn_origin_lock)
      echo "# Profile: Cloudflare CDN Origin-Lock (origin ports restricted to AS13335 CIDRs)"
      echo "# Only Cloudflare-proxied ports are allowed; Cloudflare Edge -> ${PANEL_PORT}/tcp origin."
      for cidr in "${CLOUDFLARE_IPV4_CIDRS[@]}"; do
        echo "ufw allow proto tcp from ${cidr} to any port 443 comment 'Cloudflare IPv4'"
        if [[ "$PANEL_PORT" != "443" ]]; then
          echo "ufw allow proto tcp from ${cidr} to any port ${PANEL_PORT} comment 'Cloudflare IPv4 Origin'"
        fi
      done
      for cidr in "${CLOUDFLARE_IPV6_CIDRS[@]}"; do
        echo "ufw allow proto tcp from ${cidr} to any port 443 comment 'Cloudflare IPv6'"
        if [[ "$PANEL_PORT" != "443" ]]; then
          echo "ufw allow proto tcp from ${cidr} to any port ${PANEL_PORT} comment 'Cloudflare IPv6 Origin'"
        fi
      done
      ;;
    standard)
      echo "# Profile: Standard / Direct Public IP or Domain VPS Mode"
      echo "ufw allow ${PANEL_PORT}/tcp comment 'FoxRouter Panel'"
      echo "ufw allow 80/tcp comment 'HTTP / ACME'"
      echo "ufw allow 443/tcp comment 'V2Ray TLS/REALITY'"
      echo "ufw allow 443/udp comment 'QUIC / Hysteria2 / TUIC'"
      ;;
    *)
      echo "Invalid firewall profile: ${FIREWALL_PROFILE}" >&2
      exit 2
      ;;
  esac

  echo "ufw --force enable"
}

ensure_docker_installed() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    echo "[2/6] Docker Engine & Compose plugin already installed."
    systemctl enable --now docker >/dev/null 2>&1 || true
    return 0
  fi

  echo "[2/6] Installing Docker Engine & Compose plugin..."
  if curl -fsSL --max-time 12 https://get.docker.com -o /tmp/get-docker.sh 2>/dev/null; then
    if sh /tmp/get-docker.sh; then
      rm -f /tmp/get-docker.sh
      systemctl enable --now docker
      return 0
    fi
  fi
  rm -f /tmp/get-docker.sh

  echo "  -> get.docker.com unreachable/403; falling back to Ubuntu APT docker.io + docker-compose-v2..."
  apt-get update -y
  if ! apt-get install -y docker.io docker-compose-v2; then
    apt-get install -y docker.io
    mkdir -p /usr/local/lib/docker/cli-plugins
    local arch
    arch="$(uname -m)"
    curl -fsSL "https://github.com/docker/compose/releases/latest/download/docker-compose-linux-${arch}" \
      -o /usr/local/lib/docker/cli-plugins/docker-compose
    chmod +x /usr/local/lib/docker/cli-plugins/docker-compose
  fi
  systemctl enable --now docker
}

ensure_docker_registry_reachability() {
  # Test if direct Docker Hub metadata works; if blocked (e.g. HTTP 403), configure fallback mirrors automatically
  local code
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 6 https://registry-1.docker.io/v2/ || echo 000)"
  if [[ "$code" == "403" || "$code" == "000" ]]; then
    echo "  -> Detected Docker Hub restriction (HTTP ${code}); configuring resilient registry mirrors..."
    mkdir -p /etc/docker
    if [[ ! -f /etc/docker/daemon.json ]] || ! grep -q "registry-mirrors" /etc/docker/daemon.json; then
      cat <<'EOF' > /etc/docker/daemon.json
{
  "registry-mirrors": [
    "https://docker.arvancloud.ir",
    "https://focker.ir",
    "https://dockerhub.timeweb.cloud",
    "https://docker.m.daocloud.io"
  ]
}
EOF
      systemctl restart docker
    fi
    return 1
  fi
  return 0
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ---------------------------------------------------------------------------
# Delete / Uninstall mode (--delete | --uninstall | --purge)
# Delegates to deploy/delete.sh so both entrypoints behave identically.
# ---------------------------------------------------------------------------
if [[ "$DELETE_MODE" == "1" ]]; then
  DELETE_SCRIPT="${SCRIPT_DIR}/delete.sh"
  if [[ ! -f "$DELETE_SCRIPT" ]]; then
    # Installed copies keep delete.sh next to install.sh; fall back to the install dir.
    DELETE_SCRIPT="${INSTALL_DIR}/deploy/delete.sh"
  fi
  if [[ ! -f "$DELETE_SCRIPT" ]]; then
    echo "Error: delete.sh not found next to install.sh (${SCRIPT_DIR})." >&2
    exit 1
  fi
  DELETE_ARGS=(--install-dir "$INSTALL_DIR" --ssh-port "$SSH_PORT")
  [[ "$DRY_RUN" == "1" ]] && DELETE_ARGS+=(--dry-run)
  [[ "$DELETE_ASSUME_YES" == "1" ]] && DELETE_ARGS+=(--yes)
  [[ "$KEEP_VOLUMES" == "1" ]] && DELETE_ARGS+=(--keep-volumes)
  [[ "$KEEP_IMAGES" == "1" ]] && DELETE_ARGS+=(--keep-images)
  exec bash "$DELETE_SCRIPT" "${DELETE_ARGS[@]}"
fi

if [[ "$DRY_RUN" == "1" ]]; then
  TARGET="${OUTPUT_DIR:-$(mktemp -d)}"
  mkdir -p "$TARGET"
  render_env_file > "${TARGET}/.env"
  chmod 600 "${TARGET}/.env"
  render_sysctl_bbr_conf > "${TARGET}/99-foxrouter-bbr.conf"
  render_ufw_plan > "${TARGET}/ufw-apply.sh"
  chmod 700 "${TARGET}/ufw-apply.sh"
  echo "DRY-RUN SUCCESS -> artifacts written to ${TARGET}"
  exit 0
fi

if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
  echo "Error: Please run ${APP_NAME} installer as root (sudo bash deploy/install.sh)" >&2
  exit 1
fi

ARCH="$(uname -m)"
if [[ "$ARCH" != "x86_64" && "$ARCH" != "aarch64" ]]; then
  echo "Error: Unsupported architecture '${ARCH}'. Supported: x86_64 (amd64), aarch64 (arm64)." >&2
  exit 1
fi

if [[ -f /etc/os-release ]]; then
  # shellcheck disable=SC1091
  . /etc/os-release
  if [[ "${ID:-}" != "ubuntu" && "${ID_LIKE:-}" != *"ubuntu"* && "${ID:-}" != "debian" ]]; then
    echo "Warning: Detected OS '${PRETTY_NAME:-Linux}'. Recommended target: Ubuntu 22.04 / 24.04 LTS."
  fi
fi

# Auto-promote to tunnel profile if Cloudflare flags were supplied on CLI
if [[ -n "$CF_API_TOKEN" || -n "$CF_TUNNEL_TOKEN" ]]; then
  if [[ "$FIREWALL_PROFILE" != "standard" && "$FIREWALL_PROFILE" != "cdn_origin_lock" ]]; then
    FIREWALL_PROFILE="tunnel"
  fi
fi

if [[ "$NONINTERACTIVE" != "1" && -t 0 ]]; then
  echo "========================================================================"
  echo "  ${APP_NAME} — Ubuntu VPS Stealth Proxy & Wise-Switch Installer"
  echo "========================================================================"
  echo "How would you like to open & expose your Web Control Panel?"
  echo "  1) Automatic Cloudflare Subdomain + Tunnel (HTTPS domain, ZERO open VPS ports)"
  echo "  2) Direct Public IP / Custom Domain Mode   (Open http://<IP-or-Domain>:${PANEL_PORT})"
  echo "  3) Cloudflare CDN Origin-Lock              (:443 locked to Cloudflare AS13335 IPs)"
  echo "  4) Localhost Only (127.0.0.1:${PANEL_PORT} — configure Tunnel later via CLI/SSH)"
  echo "  5) Completely Delete / Uninstall FoxRouter (remove containers, volumes, data)"
  read -r -p "Choice [1-4, default=1]: " choice
  case "${choice:-1}" in
    5|delete|uninstall|purge)
      echo ""
      echo "--- Complete FoxRouter Deletion ---"
      DELETE_SCRIPT="${SCRIPT_DIR}/delete.sh"
      if [[ ! -f "$DELETE_SCRIPT" ]]; then
        DELETE_SCRIPT="${INSTALL_DIR}/deploy/delete.sh"
      fi
      exec bash "$DELETE_SCRIPT" --install-dir "$INSTALL_DIR" --ssh-port "$SSH_PORT"
      ;;
    1)
      FIREWALL_PROFILE="tunnel"
      echo ""
      echo "--- Automatic Cloudflare Subdomain & Tunnel Setup ---"
      echo "  Create a Custom Token at https://dash.cloudflare.com/profile/api-tokens -> 'Start from scratch':"
      echo "    Policy 1 (Account - All accounts) : Cloudflare Tunnel -> Edit"
      echo "    Policy 2 (Zone    - All zones)    : Zone -> Read, DNS -> Edit"
      echo "  (Leave API Token blank if you prefer to paste an existing eyJh... Tunnel Token)"
      if [[ -z "$CF_API_TOKEN" ]]; then
        read -r -p "Cloudflare API Token: " CF_API_TOKEN
      fi
      if [[ -n "$CF_API_TOKEN" ]]; then
        if [[ -z "$CF_ROOT_DOMAIN" ]]; then
          read -r -p "Your Cloudflare Root Domain (e.g. example.com): " CF_ROOT_DOMAIN
        fi
        read -r -p "Panel Subdomain prefix or FQDN [default: ${CF_PANEL_SUBDOMAIN}]: " input_panel_sub
        CF_PANEL_SUBDOMAIN="${input_panel_sub:-$CF_PANEL_SUBDOMAIN}"
        read -r -p "Subscription Subdomain prefix or FQDN [default: ${CF_SUB_SUBDOMAIN}]: " input_sub_sub
        CF_SUB_SUBDOMAIN="${input_sub_sub:-$CF_SUB_SUBDOMAIN}"
        read -r -p "Also open direct Public IP access (http://<VPS-IP>:${PANEL_PORT}) for domestic fallback? [y/N]: " input_hybrid
        if [[ "${input_hybrid:-N}" =~ ^[Yy]$ ]]; then
          FIREWALL_PROFILE="standard"
        fi
      else
        read -r -p "Existing cloudflared Tunnel Token (eyJh..., or Enter to skip): " CF_TUNNEL_TOKEN
      fi
      ;;
    2)
      FIREWALL_PROFILE="standard"
      read -r -p "Panel Port to open on public IP/domain [default: ${PANEL_PORT}]: " input_port
      PANEL_PORT="${input_port:-$PANEL_PORT}"
      read -r -p "Public Domain or IP (leave blank to auto-detect VPS public IP): " input_host
      if [[ -n "${input_host:-}" ]]; then
        PUBLIC_HOST_OVERRIDE="$input_host"
      fi
      ;;
    3)
      FIREWALL_PROFILE="cdn_origin_lock"
      echo ""
      echo "--- Cloudflare CDN Origin-Lock Setup ---"
      echo "  IMPORTANT: Cloudflare only proxies these origin ports:"
      echo "    80, 443, 8080, 8443, 2052, 2053, 2082, 2083, 2086, 2087, 2095, 2096"
      echo "  Port :3000 is NOT proxied and returns Cloudflare Error 1003 / 522 on the domain."
      read -r -p "Origin Panel Port for the domain [default: 8080]: " input_cdn_port
      PANEL_PORT="${input_cdn_port:-8080}"
      read -r -p "Cloudflare Root Domain (e.g. example.com, blank to skip DNS auto-sync): " input_cdn_domain
      if [[ -n "${input_cdn_domain:-}" ]]; then
        CF_ROOT_DOMAIN="$input_cdn_domain"
        if [[ -z "$CF_API_TOKEN" ]]; then
          read -r -p "Cloudflare API Token (Zone:Read + DNS:Edit, blank to skip): " CF_API_TOKEN
        fi
      fi
      ;;
    *)
      FIREWALL_PROFILE="tunnel"
      ;;
  esac
fi

echo "[1/6] Installing system prerequisites & UFW..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl gnupg lsb-release ufw openssl git python3

ensure_docker_installed

echo "[3/6] Applying Linux TCP BBR & QUIC UDP socket sysctl tuning..."
render_sysctl_bbr_conf > /etc/sysctl.d/99-foxrouter-bbr.conf
sysctl --system >/dev/null 2>&1 || true

if [[ "$FIREWALL_PROFILE" == "standard" && -z "$PUBLIC_HOST_OVERRIDE" ]]; then
  PUBLIC_HOST_OVERRIDE="$(detect_public_ip)"
fi

echo "[4/6] Preparing ${INSTALL_DIR} & cryptographic vault secrets..."
mkdir -p "$INSTALL_DIR"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ "$REPO_ROOT" != "$INSTALL_DIR" ]]; then
  cp -a "${REPO_ROOT}/." "$INSTALL_DIR/"
fi

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  render_env_file > "${INSTALL_DIR}/.env"
  chmod 600 "${INSTALL_DIR}/.env"
else
    if [[ "$FIREWALL_PROFILE" == "standard" || "$FIREWALL_PROFILE" == "cdn_origin_lock" ]]; then
      # Cloudflare CDN origin-lock must still be reachable on 0.0.0.0 (UFW restricts 443/tcp
      # + the origin port strictly to Cloudflare AS13335 CIDRs).
      update_env_var "${INSTALL_DIR}/.env" "FOXROUTER_BIND_HOST" "0.0.0.0"
    else
      update_env_var "${INSTALL_DIR}/.env" "FOXROUTER_BIND_HOST" "127.0.0.1"
    fi
  update_env_var "${INSTALL_DIR}/.env" "FOXROUTER_PANEL_PORT" "$PANEL_PORT"
  if [[ -n "$PUBLIC_HOST_OVERRIDE" ]]; then
    update_env_var "${INSTALL_DIR}/.env" "FOXROUTER_PUBLIC_HOST" "$PUBLIC_HOST_OVERRIDE"
  fi
  if [[ -n "$CF_TUNNEL_TOKEN" ]]; then
    update_env_var "${INSTALL_DIR}/.env" "CLOUDFLARE_TUNNEL_TOKEN" "$CF_TUNNEL_TOKEN"
  fi
fi

echo "[5/6] Configuring UFW firewall (${FIREWALL_PROFILE}) & installing 'foxrouter' CLI..."
UFW_SCRIPT="$(mktemp)"
render_ufw_plan > "$UFW_SCRIPT"
bash "$UFW_SCRIPT"
rm -f "$UFW_SCRIPT"

chmod +x "${INSTALL_DIR}/deploy/foxrouter.sh"
ln -sf "${INSTALL_DIR}/deploy/foxrouter.sh" /usr/local/bin/foxrouter

echo "[6/6] Building & launching hardened Docker Compose stack..."
cd "$INSTALL_DIR"
if ensure_docker_registry_reachability; then
  docker compose -f deploy/docker-compose.yml --env-file .env up -d --build --force-recreate
else
  docker pull node:22-bookworm-slim
  docker pull golang:1.26-alpine
  docker pull alpine:3.21
  docker pull cloudflare/cloudflared:latest || true
  COMPOSE_DOCKER_CLI_BUILD=0 DOCKER_BUILDKIT=0 \
    docker compose -f deploy/docker-compose.yml --env-file .env up -d --build --force-recreate
fi

# Ensure non-root UIDs (10002 foxpanel, 10001 foxcore) own named volume roots under classic Docker builder
docker run --rm -v firefox-proxy-router_panel_data:/data alpine:3.21 chown -R 10002:10002 /data >/dev/null 2>&1 || true
docker run --rm -v firefox-proxy-router_firefox_core_data:/data alpine:3.21 chown -R 10001:10001 /data >/dev/null 2>&1 || true

echo "  -> Waiting for FoxRouter Control Panel API to become healthy..."
for _ in $(seq 1 45); do
  if curl -fsS "http://127.0.0.1:${PANEL_PORT}/api/health" >/dev/null 2>&1; then
    break
  fi
  sleep 1
done

PROVISIONED_PANEL_URL=""
if [[ -n "$CF_API_TOKEN" && -n "$CF_ROOT_DOMAIN" ]]; then
  PANEL_FQDN="$(normalize_fqdn "$CF_PANEL_SUBDOMAIN" "$CF_ROOT_DOMAIN")"
  SUB_FQDN="$(normalize_fqdn "$CF_SUB_SUBDOMAIN" "$CF_ROOT_DOMAIN")"
  echo "  -> Provisioning Cloudflare Tunnel & proxied DNS CNAME (${PANEL_FQDN})..."
  if foxrouter cloudflare-auto \
      --api-token "$CF_API_TOKEN" \
      --domain "$CF_ROOT_DOMAIN" \
      --panel-hostname "$PANEL_FQDN" \
      --sub-hostname "$SUB_FQDN" \
      --tunnel-name "$CF_TUNNEL_NAME" \
      ${CF_ACCOUNT_ID:+--account-id "$CF_ACCOUNT_ID"} \
      ${CF_ZONE_ID:+--zone-id "$CF_ZONE_ID"}; then
    PROVISIONED_PANEL_URL="https://${PANEL_FQDN}"
  else
    echo "  Warning: Automatic Cloudflare provisioning encountered an error." >&2
    echo "  You can re-run anytime with: sudo foxrouter cloudflare-auto" >&2
  fi
elif [[ -n "$CF_TUNNEL_TOKEN" ]]; then
  foxrouter tunnel-setup "$CF_TUNNEL_TOKEN" || true
fi

# shellcheck disable=SC1091
source "${INSTALL_DIR}/.env"

DETECTED_IP="${FOXROUTER_PUBLIC_HOST:-$(detect_public_ip)}"

echo ""
echo "======================================================================"
echo "  FirefoxProxyRouter Installed Successfully! (100% TUN-Free Loopback)"
echo "======================================================================"
if [[ -n "$PROVISIONED_PANEL_URL" ]]; then
  echo "  Public Panel URL   : ${PROVISIONED_PANEL_URL}"
elif [[ "$FIREWALL_PROFILE" == "standard" && -n "$DETECTED_IP" ]]; then
  echo "  Public Panel URL   : http://${DETECTED_IP}:${FOXROUTER_PANEL_PORT}"
fi
echo "  Local Bind Address : http://${FOXROUTER_BIND_HOST}:${FOXROUTER_PANEL_PORT}"
echo "  Admin Username     : ${FOXROUTER_ADMIN_USER}"
echo "  Initial Password   : ${FOXROUTER_ADMIN_PASSWORD}"
echo "  Firewall Profile   : ${FIREWALL_PROFILE}"
echo "  Management CLI     : sudo foxrouter"
echo "======================================================================"
if [[ -z "$PROVISIONED_PANEL_URL" && "$FIREWALL_PROFILE" == "tunnel" ]]; then
  echo "  To expose the panel on your Cloudflare subdomain automatically:"
  echo "    sudo foxrouter cloudflare-auto"
  echo "  Or expose directly on your VPS Public IP / Domain:"
  echo "    sudo foxrouter expose-public"
  echo "======================================================================"
fi
