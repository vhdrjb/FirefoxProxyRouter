#!/usr/bin/env bash
# ==============================================================================
# FirefoxProxyRouter — One-Line Ubuntu 22.04 / 24.04 LTS Production Installer
#
# Combines:
#  - Custom TUN-Free Go Firefox Core (127.0.0.1:10810..1081N, uTLS + Wise-Switching)
#  - Headless 3x-ui Multi-Protocol V2Ray Engine + Zero-Reconfig x-ui.db Importer
#  - Direct DNS A-record support and VPS public-IP access
#  - Direct Public IP / Domain Mode (`standard`) + `foxrouter` Management CLI
#
# Supports:
#  - Interactive Ubuntu Server TTY install (direct VPS public-IP access)
#  - Non-interactive CLI / cloud-init (`FOXROUTER_NONINTERACTIVE=1`)
#  - Safe verification dry-run (`FOXROUTER_DRY_RUN=1 --output-dir <path>`)
#  - Restricted-network resilient Docker install & Registry Mirror auto-fallback
# ==============================================================================

set -euo pipefail

APP_NAME="FirefoxProxyRouter"
INSTALL_DIR="${FOXROUTER_INSTALL_DIR:-/opt/foxrouter}"
FIREWALL_PROFILE="${FOXROUTER_FIREWALL_PROFILE:-standard}" # Direct VPS access only
PANEL_PORT="${FOXROUTER_PANEL_PORT:-3000}"
SSH_PORT="${FOXROUTER_SSH_PORT:-22}"
SSH_PORT_EXPLICIT="${FOXROUTER_SSH_PORT:+1}"
SSH_PORT_EXPLICIT="${SSH_PORT_EXPLICIT:-0}"
DRY_RUN="${FOXROUTER_DRY_RUN:-0}"
NONINTERACTIVE="${FOXROUTER_NONINTERACTIVE:-0}"
OUTPUT_DIR=""
DELETE_MODE="${FOXROUTER_DELETE:-0}"
DELETE_ASSUME_YES="${FOXROUTER_DELETE_YES:-0}"
KEEP_VOLUMES="${FOXROUTER_KEEP_VOLUMES:-0}"
KEEP_IMAGES="${FOXROUTER_KEEP_IMAGES:-0}"

PUBLIC_HOST_OVERRIDE="${FOXROUTER_PUBLIC_HOST:-}"


usage() {
  cat <<EOF
Usage: sudo bash install.sh [options]

Options:
  --firewall-profile <standard>                         Direct VPS firewall profile (default: standard)
  --panel-port <port>                                   Private Nginx upstream port (default: 3000)
  --ssh-port <port>                                     SSH port to preserve in UFW (default: 22)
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
      SSH_PORT_EXPLICIT="1"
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
FOXROUTER_SSH_PORT=${SSH_PORT}
FOXROUTER_PUBLIC_HOST=${PUBLIC_HOST_OVERRIDE}
FOXROUTER_MASTER_KEY=${master_key}
FOXROUTER_ADMIN_USER=admin
FOXROUTER_ADMIN_PASSWORD=${admin_pass}
FOXROUTER_INTERNAL_TOKEN=${internal_token}
FOXROUTER_SOCKS_PASSWORD=${socks_pass}
THREEXUI_USERNAME=admin
THREEXUI_PASSWORD=${xui_pass}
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
  echo "ufw default deny incoming"
  echo "ufw default allow outgoing"
  echo "ufw allow ${SSH_PORT}/tcp comment 'FoxRouter SSH'"

  if [[ "$FIREWALL_PROFILE" != "standard" ]]; then
    echo "Only the standard direct VPS firewall profile is supported." >&2
    exit 2
  fi
  echo "# Profile: Nginx reverse proxy on standard HTTP port; app port remains loopback-only"
  echo "ufw allow 80/tcp comment 'FoxRouter HTTP Proxy'"
  echo "ufw allow 443/tcp comment 'V2Ray TLS/REALITY'"
  echo "ufw allow 443/udp comment 'QUIC / Hysteria2 / TUIC'"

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

if [[ "$SSH_PORT_EXPLICIT" != "1" && -f "${INSTALL_DIR}/.env" ]]; then
  configured_ssh_port="$(sed -n 's/^FOXROUTER_SSH_PORT=//p' "${INSTALL_DIR}/.env" | tail -n 1)"
  if [[ "$configured_ssh_port" =~ ^[0-9]{1,5}$ ]]; then
    SSH_PORT="$configured_ssh_port"
  fi
fi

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
  DELETE_ARGS=(--install-dir "$INSTALL_DIR")
  [[ "$SSH_PORT_EXPLICIT" == "1" ]] && DELETE_ARGS+=(--ssh-port "$SSH_PORT")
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

if [[ "$NONINTERACTIVE" != "1" && -t 0 ]]; then
  echo "========================================================================"
  echo "  ${APP_NAME} — Nginx Reverse-Proxy Installer"
  echo "========================================================================"
  echo "Nginx serves the panel on HTTP port 80 and proxies privately to the app port."
  echo "Point your domain's DNS-only A record to the VPS public IPv4."
  read -r -p "Private panel upstream port [default: ${PANEL_PORT}]: " input_port
  PANEL_PORT="${input_port:-$PANEL_PORT}"
  read -r -p "Public Domain or IP (blank to auto-detect VPS public IPv4): " input_host
  [[ -n "${input_host:-}" ]] && PUBLIC_HOST_OVERRIDE="$input_host"
fi

echo "[1/6] Installing system prerequisites & UFW..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl gnupg lsb-release ufw openssl git python3

ensure_docker_installed

echo "[3/6] Applying Linux TCP BBR & QUIC UDP socket sysctl tuning..."
render_sysctl_bbr_conf > /etc/sysctl.d/99-foxrouter-bbr.conf
sysctl --system >/dev/null 2>&1 || true

if [[ -z "$PUBLIC_HOST_OVERRIDE" ]]; then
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
    update_env_var "${INSTALL_DIR}/.env" "FOXROUTER_BIND_HOST" "127.0.0.1"
  update_env_var "${INSTALL_DIR}/.env" "FOXROUTER_PANEL_PORT" "$PANEL_PORT"
  update_env_var "${INSTALL_DIR}/.env" "FOXROUTER_SSH_PORT" "$SSH_PORT"
  if [[ -n "$PUBLIC_HOST_OVERRIDE" ]]; then
    update_env_var "${INSTALL_DIR}/.env" "FOXROUTER_PUBLIC_HOST" "$PUBLIC_HOST_OVERRIDE"
  fi
fi
# Old Tunnel credentials and settings are not used by the direct-DNS deployment.
sed -i '/^CLOUDFLARE_TUNNEL_TOKEN=/d; /^CLOUDFLARED_PROTOCOL=/d; /^FOXROUTER_TUNNEL_ORIGIN_PORT=/d' "${INSTALL_DIR}/.env"

echo "[5/6] Configuring UFW firewall (${FIREWALL_PROFILE}) & installing 'foxrouter' CLI..."
UFW_SCRIPT="$(mktemp)"
render_ufw_plan > "$UFW_SCRIPT"
bash "$UFW_SCRIPT"
rm -f "$UFW_SCRIPT"

chmod +x "${INSTALL_DIR}/deploy/foxrouter.sh"
ln -sf "${INSTALL_DIR}/deploy/foxrouter.sh" /usr/local/bin/foxrouter

echo "[6/6] Building & launching hardened Docker Compose stack..."
# Remove a connector left over by a prior Tunnel-based installation.
docker rm -f foxrouter-cloudflared >/dev/null 2>&1 || true
cd "$INSTALL_DIR"
if ensure_docker_registry_reachability; then
  docker compose -f deploy/docker-compose.yml --env-file .env up -d --build --force-recreate
else
  docker pull node:22-bookworm-slim
  docker pull golang:1.26-alpine
  docker pull alpine:3.21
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
if ! curl -fsS "http://127.0.0.1:${PANEL_PORT}/api/health" >/dev/null 2>&1; then
  echo "Error: FoxRouter panel did not become healthy on its loopback upstream port ${PANEL_PORT}." >&2
  docker compose -f deploy/docker-compose.yml --env-file .env logs --tail=80 foxrouter-panel >&2 || true
  exit 1
fi
if ! curl -fsS "http://127.0.0.1/api/health" >/dev/null 2>&1; then
  echo "Error: Nginx could not proxy the panel on HTTP port 80. Ensure port 80 is free and check foxrouter-nginx logs." >&2
  docker compose -f deploy/docker-compose.yml --env-file .env logs --tail=80 foxrouter-nginx >&2 || true
  exit 1
fi

# shellcheck disable=SC1091
source "${INSTALL_DIR}/.env"

DETECTED_IP="${FOXROUTER_PUBLIC_HOST:-$(detect_public_ip)}"

echo ""
echo "======================================================================"
echo "  FirefoxProxyRouter Installed Successfully! (Nginx reverse proxy enabled)"
echo "======================================================================"
if [[ -n "$DETECTED_IP" ]]; then
  echo "  Public Panel URL   : http://${DETECTED_IP}/"
fi
echo "  Private App URL    : http://${FOXROUTER_BIND_HOST}:${FOXROUTER_PANEL_PORT} (Nginx upstream)"
echo "  Admin Username     : ${FOXROUTER_ADMIN_USER}"
echo "  Initial Password   : ${FOXROUTER_ADMIN_PASSWORD}"
echo "  Firewall Profile   : ${FIREWALL_PROFILE}"
echo "  Management CLI     : sudo foxrouter"
echo "======================================================================"
