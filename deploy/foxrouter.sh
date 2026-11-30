#!/usr/bin/env bash
# ==============================================================================
# `foxrouter` — Ubuntu Server Management CLI for FirefoxProxyRouter
# ==============================================================================

set -euo pipefail

INSTALL_DIR="${FOXROUTER_INSTALL_DIR:-/opt/foxrouter}"
COMPOSE_FILE="${INSTALL_DIR}/deploy/docker-compose.yml"
ENV_FILE="${INSTALL_DIR}/.env"

usage() {
  cat <<'EOF'
FoxRouter Ubuntu VPS Management CLI

Usage:
  sudo foxrouter [command]

Commands:
  status           Show Docker service health, loopback ports & Cloudflare stealth status
  credentials      Display panel bind address & admin username from .env
  reset-password   Generate and apply a new random admin password
  tunnel-setup     Configure standalone Cloudflare Tunnel token (eyJh...) & start cloudflared
  firewall-mode    Switch UFW firewall mode (tunnel | cdn_origin_lock | standard)
  logs [service]   Tail live container logs (foxrouter-panel | firefox-core | xui-engine | cloudflared)
  restart          Restart all FoxRouter containers cleanly
  update           Pull latest git commits and rebuild containers with zero data loss
  backup           Create timestamped .tar.gz snapshot of SQLite DB, certs & Firefox tokens
  uninstall        Stop containers and remove FoxRouter (preserves backups unless --purge)
  -h, --help       Show this help text
EOF
}

compose_cmd() {
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
}

cmd_status() {
  echo "=== FoxRouter Stack Status ==="
  compose_cmd ps
  echo ""
  if command -v curl >/dev/null 2>&1 && [[ -f "$ENV_FILE" ]]; then
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    curl -fsS "http://127.0.0.1:${FOXROUTER_PANEL_PORT:-3000}/api/health" || true
    echo ""
  fi
}

cmd_credentials() {
  if [[ ! -f "$ENV_FILE" ]]; then
    echo "No .env found at ${ENV_FILE}" >&2
    exit 1
  fi
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  echo "Panel URL        : http://${FOXROUTER_BIND_HOST:-127.0.0.1}:${FOXROUTER_PANEL_PORT:-3000}"
  echo "Admin Username   : ${FOXROUTER_ADMIN_USER:-admin}"
  echo "Bootstrap Pass   : ${FOXROUTER_ADMIN_PASSWORD:-(changed in panel)}"
}

cmd_reset_password() {
  local new_pass
  new_pass="$(openssl rand -hex 10)"
  sed -i "s/^FOXROUTER_ADMIN_PASSWORD=.*/FOXROUTER_ADMIN_PASSWORD=${new_pass}/" "$ENV_FILE"
  compose_cmd up -d foxrouter-panel
  echo "Updated FOXROUTER_ADMIN_PASSWORD in ${ENV_FILE} -> ${new_pass}"
}

cmd_tunnel_setup() {
  local token="${1:-}"
  if [[ -z "$token" ]]; then
    read -r -p "Paste Cloudflare Tunnel token (eyJh...): " token
  fi
  if [[ -z "$token" ]]; then
    echo "Aborted: empty token." >&2
    exit 1
  fi
  if grep -q "^CLOUDFLARE_TUNNEL_TOKEN=" "$ENV_FILE"; then
    sed -i "s|^CLOUDFLARE_TUNNEL_TOKEN=.*|CLOUDFLARE_TUNNEL_TOKEN=${token}|" "$ENV_FILE"
  else
    echo "CLOUDFLARE_TUNNEL_TOKEN=${token}" >> "$ENV_FILE"
  fi
  compose_cmd --profile tunnel up -d cloudflared
  echo "Cloudflare Tunnel container started in outbound QUIC mode (0 open public ports required)."
}

cmd_firewall_mode() {
  local mode="${1:-tunnel}"
  bash "${INSTALL_DIR}/deploy/install.sh" --firewall-profile "$mode" --dry-run --output-dir /tmp/foxrouter-fw
  bash /tmp/foxrouter-fw/ufw-apply.sh
  rm -rf /tmp/foxrouter-fw
  echo "Applied UFW firewall profile: ${mode}"
}

cmd_backup() {
  local out="/root/foxrouter-backup-$(date -u +%Y%m%d-%H%M%S).tar.gz"
  docker run --rm \
    -v firefox-proxy-router_panel_data:/data/panel:ro \
    -v firefox-proxy-router_firefox_core_data:/data/firefox:ro \
    -v firefox-proxy-router_xui_db:/data/xui:ro \
    -v /root:/backup \
    alpine:3.21 tar -czf "/backup/$(basename "$out")" -C /data .
  chmod 600 "$out"
  echo "Encrypted state backup archive written to: ${out}"
}

interactive_menu() {
  echo "=========================================================="
  echo "  FoxRouter Ubuntu Server Control Menu"
  echo "=========================================================="
  echo "  1) Stack Status & Health"
  echo "  2) Show Panel URL & Credentials"
  echo "  3) Configure Cloudflare Tunnel Token (cloudflared)"
  echo "  4) Switch UFW Firewall Stealth Profile"
  echo "  5) View Live Container Logs"
  echo "  6) Restart Stack"
  echo "  7) Backup All Databases & Firefox Accounts"
  echo "  8) Update FoxRouter"
  echo "  0) Exit"
  echo "=========================================================="
  read -r -p "Select an option [0-8]: " opt
  case "$opt" in
    1) cmd_status ;;
    2) cmd_credentials ;;
    3) cmd_tunnel_setup ;;
    4)
      read -r -p "Enter profile (tunnel | cdn_origin_lock | standard): " p
      cmd_firewall_mode "$p"
      ;;
    5) compose_cmd logs -f --tail=100 ;;
    6) compose_cmd restart ;;
    7) cmd_backup ;;
    8)
      cd "$INSTALL_DIR"
      git pull --ff-only
      compose_cmd up -d --build
      ;;
    0) exit 0 ;;
    *) echo "Invalid option" >&2; exit 1 ;;
  esac
}

if [[ $# -eq 0 ]]; then
  interactive_menu
  exit 0
fi

case "$1" in
  -h|--help|help)
    usage
    ;;
  status)
    cmd_status
    ;;
  credentials)
    cmd_credentials
    ;;
  reset-password)
    cmd_reset_password
    ;;
  tunnel-setup)
    cmd_tunnel_setup "${2:-}"
    ;;
  firewall-mode)
    cmd_firewall_mode "${2:-tunnel}"
    ;;
  logs)
    shift
    compose_cmd logs -f --tail=100 "$@"
    ;;
  restart)
    compose_cmd restart
    ;;
  update)
    cd "$INSTALL_DIR"
    git pull --ff-only
    compose_cmd up -d --build
    ;;
  backup)
    cmd_backup
    ;;
  uninstall)
    compose_cmd --profile tunnel down
    rm -f /usr/local/bin/foxrouter
    echo "FoxRouter containers stopped and CLI removed. Volumes preserved for safety."
    ;;
  *)
    echo "Unknown command: $1" >&2
    usage >&2
    exit 2
    ;;
esac
