#!/usr/bin/env bash
# ==============================================================================
# FirefoxProxyRouter — One-Line Ubuntu 22.04 / 24.04 LTS Production Installer
#
# Combines:
#  - Custom TUN-Free Go Firefox Core (127.0.0.1:10810..1081N, uTLS + Wise-Switching)
#  - Headless 3x-ui Multi-Protocol V2Ray Engine + Zero-Reconfig x-ui.db Importer
#  - Cloudflare Tunnel (cloudflared) & AS13335 Origin-Lock VPS IP Cloaking
#  - Animated React Web Control Panel + `foxrouter` Management CLI
#
# Supports:
#  - Interactive Ubuntu Server TTY install
#  - Non-interactive cloud-init (`FOXROUTER_NONINTERACTIVE=1`)
#  - Safe verification dry-run (`FOXROUTER_DRY_RUN=1 --output-dir <path>`)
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
  --firewall-profile <tunnel|cdn_origin_lock|standard>  Firewall stealth profile (default: tunnel)
  --panel-port <port>                                   Local/public panel port (default: 3000)
  --ssh-port <port>                                     SSH port to preserve in UFW (default: 22)
  --dry-run                                             Generate configs into --output-dir without root mutations
  --output-dir <dir>                                    Target directory for --dry-run output
  -h, --help                                            Show this help text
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
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    --output-dir)
      OUTPUT_DIR="$2"
      shift 2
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
  if [[ "$FIREWALL_PROFILE" == "standard" ]]; then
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
FOXROUTER_PUBLIC_HOST=
FOXROUTER_MASTER_KEY=${master_key}
FOXROUTER_ADMIN_USER=admin
FOXROUTER_ADMIN_PASSWORD=${admin_pass}
FOXROUTER_INTERNAL_TOKEN=${internal_token}
FOXROUTER_SOCKS_PASSWORD=${socks_pass}
THREEXUI_USERNAME=admin
THREEXUI_PASSWORD=${xui_pass}
CLOUDFLARE_TUNNEL_TOKEN=
EOF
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
      echo "# Profile: Cloudflare CDN Origin-Lock (:443 restricted to AS13335 CIDRs)"
      for cidr in "${CLOUDFLARE_IPV4_CIDRS[@]}"; do
        echo "ufw allow proto tcp from ${cidr} to any port 443 comment 'Cloudflare IPv4'"
      done
      for cidr in "${CLOUDFLARE_IPV6_CIDRS[@]}"; do
        echo "ufw allow proto tcp from ${cidr} to any port 443 comment 'Cloudflare IPv6'"
      done
      ;;
    standard)
      echo "# Profile: Standard / Hybrid VPS Mode"
      echo "ufw allow ${PANEL_PORT}/tcp comment 'FoxRouter Panel'"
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
  echo "=================================================================="
  echo "  ${APP_NAME} — Ubuntu VPS Stealth Proxy & Wise-Switch Installer"
  echo "=================================================================="
  echo "Select Firewall Stealth Profile:"
  echo "  1) Cloudflare Tunnel Dark Mode (Recommended — ZERO open public ports)"
  echo "  2) Cloudflare CDN Origin-Lock  (:443 locked to Cloudflare AS13335 IPs)"
  echo "  3) Standard / Hybrid VPS Mode  (Direct REALITY / UDP + Panel port)"
  read -r -p "Choice [1-3, default=1]: " choice
  case "${choice:-1}" in
    2) FIREWALL_PROFILE="cdn_origin_lock" ;;
    3) FIREWALL_PROFILE="standard" ;;
    *) FIREWALL_PROFILE="tunnel" ;;
  esac
fi

echo "[1/6] Installing system prerequisites & UFW..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -y
apt-get install -y --no-install-recommends ca-certificates curl gnupg lsb-release ufw openssl git

if ! command -v docker >/dev/null 2>&1; then
  echo "[2/6] Installing official Docker Engine & Compose plugin..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
else
  echo "[2/6] Docker Engine already installed."
fi

echo "[3/6] Applying Linux TCP BBR & QUIC UDP socket sysctl tuning..."
render_sysctl_bbr_conf > /etc/sysctl.d/99-foxrouter-bbr.conf
sysctl --system >/dev/null 2>&1 || true

echo "[4/6] Preparing ${INSTALL_DIR} & cryptographic vault secrets..."
mkdir -p "$INSTALL_DIR"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"

if [[ "$REPO_ROOT" != "$INSTALL_DIR" ]]; then
  cp -a "${REPO_ROOT}/." "$INSTALL_DIR/"
fi

if [[ ! -f "${INSTALL_DIR}/.env" ]]; then
  render_env_file > "${INSTALL_DIR}/.env"
  chmod 600 "${INSTALL_DIR}/.env"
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
docker compose -f deploy/docker-compose.yml --env-file .env up -d --build

# shellcheck disable=SC1091
source "${INSTALL_DIR}/.env"

echo ""
echo "======================================================================"
echo "  FirefoxProxyRouter Installed Successfully! (100% TUN-Free Loopback)"
echo "======================================================================"
echo "  Panel Bind Address : http://${FOXROUTER_BIND_HOST}:${FOXROUTER_PANEL_PORT}"
echo "  Admin Username     : ${FOXROUTER_ADMIN_USER}"
echo "  Initial Password   : ${FOXROUTER_ADMIN_PASSWORD}"
echo "  Firewall Profile   : ${FIREWALL_PROFILE}"
echo "  Management CLI     : sudo foxrouter"
echo "======================================================================"
if [[ "$FIREWALL_PROFILE" == "tunnel" ]]; then
  echo "  Tip: Run 'ssh -L 3000:127.0.0.1:${FOXROUTER_PANEL_PORT} root@<vps-ip>'"
  echo "  for initial login, then enable Cloudflare Tunnel inside the Web GUI!"
  echo "======================================================================"
fi
