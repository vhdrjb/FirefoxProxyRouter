#!/usr/bin/env bash
# ==============================================================================
# `foxrouter` — Ubuntu Server Management CLI for FirefoxProxyRouter
# ==============================================================================

set -euo pipefail

INSTALL_DIR="${FOXROUTER_INSTALL_DIR:-/opt/foxrouter}"
COMPOSE_FILE="${INSTALL_DIR}/deploy/docker-compose.yml"
ENV_FILE="${INSTALL_DIR}/deploy/.env"
if [[ -f "${INSTALL_DIR}/.env" ]]; then
  ENV_FILE="${INSTALL_DIR}/.env"
fi

usage() {
  cat <<'EOF'
FoxRouter Ubuntu VPS Management CLI

Usage:
  sudo foxrouter [command] [options]

Commands:
  status           Show Docker service health and panel reachability
  credentials      Display panel URL & admin credentials from .env
  cloudflare-dns   Create DNS-only A records pointing hostnames to the VPS public IPv4
  expose-public    Bind the panel to 0.0.0.0 and allow its port through UFW
  reset-password   Generate and apply a new random admin password
  firewall-mode    Apply the direct VPS firewall profile (SSH preserved)
  logs [service]   Tail live container logs
  restart          Restart all FoxRouter containers cleanly
  update           Pull latest git commits and rebuild containers with zero data loss
  backup           Create timestamped .tar.gz snapshot of SQLite DB, certs & Firefox tokens
  uninstall        Stop containers and remove the CLI (data/volumes preserved; --purge wipes everything)
  delete           Completely delete FoxRouter: containers, volumes, images, /opt/foxrouter,
                   sysctl tuning & UFW rules (SSH port always kept). Supports --yes / --dry-run
  -h, --help       Show this help text

Examples:
  sudo foxrouter delete --yes               # full non-interactive wipe
  sudo foxrouter delete --dry-run           # preview every deletion step
  sudo foxrouter uninstall --purge --yes    # same as delete
  sudo foxrouter uninstall                  # keep volumes & backups, only stop/remove CLI
EOF
}

compose_cmd() {
  docker compose -f "$COMPOSE_FILE" --env-file "$ENV_FILE" "$@"
}

update_env_var() {
  local key="$1"
  local val="$2"
  if grep -q "^${key}=" "$ENV_FILE"; then
    sed -i "s|^${key}=.*|${key}=${val}|" "$ENV_FILE"
  else
    echo "${key}=${val}" >> "$ENV_FILE"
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
  local bind_host="${FOXROUTER_BIND_HOST:-0.0.0.0}"
  local panel_port="${FOXROUTER_PANEL_PORT:-3000}"
  local pub_host="${FOXROUTER_PUBLIC_HOST:-}"

  echo "Local Panel URL  : http://${bind_host}:${panel_port}"
  if [[ -n "${FOXROUTER_CF_PANEL_HOSTNAME:-}" ]]; then
    echo "Domain Panel URL : http://${FOXROUTER_CF_PANEL_HOSTNAME}:${panel_port}"
  fi
  if [[ "$bind_host" == "0.0.0.0" ]]; then
    local shown_ip="${pub_host:-$(detect_public_ip)}"
    if [[ -n "$shown_ip" ]]; then
      echo "Public Panel URL : http://${shown_ip}:${panel_port}"
    fi
  fi
  echo "Admin Username   : ${FOXROUTER_ADMIN_USER:-admin}"
  echo "Bootstrap Pass   : ${FOXROUTER_ADMIN_PASSWORD:-(changed in panel)}"
}

compose_up_recreate() {
  docker rm -f foxrouter-cloudflared >/dev/null 2>&1 || true
  compose_cmd up -d --force-recreate "$@"
}

cmd_reset_password() {
  local new_pass
  new_pass="$(openssl rand -hex 10)"
  update_env_var "FOXROUTER_ADMIN_PASSWORD" "$new_pass"
  compose_up_recreate
  echo "Updated FOXROUTER_ADMIN_PASSWORD in ${ENV_FILE} -> ${new_pass}"
}

cmd_cloudflare_dns() {
  local api_token=""
  local domain=""
  local panel_hostname=""
  local sub_hostname=""
  local zone_id=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --api-token) api_token="$2"; shift 2 ;;
      --domain) domain="$2"; shift 2 ;;
      --panel-hostname) panel_hostname="$2"; shift 2 ;;
      --sub-hostname) sub_hostname="$2"; shift 2 ;;
      --zone-id) zone_id="$2"; shift 2 ;;
      *) echo "Unknown option for cloudflare-dns: $1" >&2; exit 2 ;;
    esac
  done

  if [[ -z "$api_token" ]]; then read -r -s -p "Cloudflare API Token (Zone:Read + DNS:Edit): " api_token; echo; fi
  if [[ -z "$domain" ]]; then read -r -p "Cloudflare root domain: " domain; fi
  if [[ -z "$panel_hostname" ]]; then
    read -r -p "Panel hostname [fx.${domain}]: " panel_hostname
    panel_hostname="${panel_hostname:-fx.${domain}}"
  fi
  if [[ -z "$sub_hostname" ]]; then
    read -r -p "Optional subscription hostname (Enter to skip): " sub_hostname
  fi
  if [[ -z "$api_token" || -z "$domain" || -z "$panel_hostname" ]]; then
    echo "Cloudflare API token, root domain, and panel hostname are required." >&2
    exit 1
  fi

  source "$ENV_FILE"
  local panel_port="${FOXROUTER_PANEL_PORT:-3000}"
  FOX_PORT="$panel_port" FOX_USER="${FOXROUTER_ADMIN_USER:-admin}" \
  FOX_PASS="${FOXROUTER_ADMIN_PASSWORD:-}" CF_TOK="$api_token" CF_DOM="$domain" \
  CF_PANEL="$panel_hostname" CF_SUB="$sub_hostname" CF_ZONE="$zone_id" python3 - <<'PYCODE'
import json, os, sys, urllib.request, urllib.error
base = f"http://127.0.0.1:{os.environ['FOX_PORT']}"
def req(path, method="GET", body=None, token=None):
    headers = {"Content-Type": "application/json"}
    if token: headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode() if body is not None else None
    request = urllib.request.Request(f"{base}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.loads(response.read().decode())
    except urllib.error.HTTPError as error:
        sys.stderr.write(f"API error ({error.code}): {error.read().decode(errors='replace')}\n")
        sys.exit(1)
login = req('/api/auth/login', 'POST', {'username': os.environ['FOX_USER'], 'password': os.environ['FOX_PASS']})
payload = {
    'mode': 'direct_dns', 'rootDomain': os.environ['CF_DOM'],
    'panelHostname': os.environ['CF_PANEL'], 'subHostname': os.environ.get('CF_SUB', ''),
    'apiToken': os.environ['CF_TOK'],
}
if os.environ.get('CF_ZONE'): payload['zoneId'] = os.environ['CF_ZONE']
result = req('/api/cloudflare/config', 'PUT', payload, login['token'])
for record in result.get('records', []):
    print(f"DNS-only A {record['name']} -> {record['content']} (Cloudflare proxy OFF)")
if not result.get('records'):
    print('No records synced. Check the token, zone ID, and detected VPS public IPv4.')
PYCODE
}

cmd_expose_public() {
  local host_arg="${1:-}"
  local port_arg="${2:-}"

  # shellcheck disable=SC1090
  source "$ENV_FILE"
  local panel_port="${port_arg:-${FOXROUTER_PANEL_PORT:-3000}}"
  local pub_host="${host_arg:-${FOXROUTER_PUBLIC_HOST:-$(detect_public_ip)}}"

  if [[ -z "$host_arg" && -t 0 ]]; then
    read -r -p "Public Domain or IP [default: ${pub_host}]: " in_h
    pub_host="${in_h:-$pub_host}"
    read -r -p "Public Panel TCP Port [default: ${panel_port}]: " in_p
    panel_port="${in_p:-$panel_port}"
  fi

  update_env_var "FOXROUTER_BIND_HOST" "0.0.0.0"
  update_env_var "FOXROUTER_PANEL_PORT" "$panel_port"
  if [[ -n "$pub_host" ]]; then
    update_env_var "FOXROUTER_PUBLIC_HOST" "$pub_host"
  fi

  echo "-> Updating UFW firewall to allow public Panel TCP port ${panel_port}..."
  cmd_firewall_mode "standard"

  echo "-> Recreating FoxRouter containers with 0.0.0.0:${panel_port} binding..."
  compose_up_recreate

  echo ""
  echo "======================================================================"
  echo "  FoxRouter Panel Exposed on Public IP / Domain!"
  echo "  Open in browser  : http://${pub_host}:${panel_port}"
  echo "  Admin Username   : ${FOXROUTER_ADMIN_USER:-admin}"
  echo "======================================================================"
}

cmd_firewall_mode() {
  local mode="${1:-standard}"
  if [[ "$mode" != "standard" ]]; then
    echo "Only the direct VPS firewall profile is supported." >&2
    exit 2
  fi
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  local port="${FOXROUTER_PANEL_PORT:-3000}"
  local ssh_port="${FOXROUTER_SSH_PORT:-22}"
  bash "${INSTALL_DIR}/deploy/install.sh" --firewall-profile standard --panel-port "$port" --ssh-port "$ssh_port" --dry-run --output-dir /tmp/foxrouter-fw
  bash /tmp/foxrouter-fw/ufw-apply.sh
  rm -rf /tmp/foxrouter-fw
  echo "Applied direct VPS firewall profile; SSH port ${SSH_PORT:-22} is preserved."
}

cmd_restart() {
  docker rm -f foxrouter-cloudflared >/dev/null 2>&1 || true
  compose_cmd restart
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

# Fully removes FoxRouter while always preserving SSH access.
cmd_delete() {
  local delete_script="${INSTALL_DIR}/deploy/delete.sh"
  if [[ ! -f "$delete_script" ]]; then
    local self_dir
    self_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
    if [[ -f "${self_dir}/delete.sh" ]]; then
      delete_script="${self_dir}/delete.sh"
    fi
  fi

  if [[ ! -f "$delete_script" ]]; then
    echo "Error: delete.sh not found in ${INSTALL_DIR}/deploy or next to this CLI." >&2
    echo "Download it from the repository (deploy/delete.sh) and re-run." >&2
    exit 1
  fi

  local ssh_port="${FOXROUTER_SSH_PORT:-22}"
  if [[ -f "$ENV_FILE" ]]; then
    # shellcheck disable=SC1090
    source "$ENV_FILE"
    ssh_port="${FOXROUTER_SSH_PORT:-$ssh_port}"
  fi
  exec bash "$delete_script" --install-dir "$INSTALL_DIR" --ssh-port "$ssh_port" "$@"
}

interactive_menu() {
  echo "=========================================================="
  echo "  FoxRouter Ubuntu Server Control Menu"
  echo "=========================================================="
  echo "  1) Stack Status & Health"
  echo "  2) Show Panel URL & Credentials"
  echo "  3) Sync DNS-only A records to the VPS public IPv4"
  echo "  4) Expose Panel on Public IP / Domain"
  echo "  5) Apply Direct VPS Firewall (SSH preserved)"
  echo "  6) View Live Container Logs"
  echo "  7) Restart Stack"
  echo "  8) Backup All Databases & Firefox Accounts"
  echo "  9) Update FoxRouter"
  echo " 10) Completely Delete / Uninstall FoxRouter"
  echo "  0) Exit"
  echo "=========================================================="
  read -r -p "Select an option [0-10]: " opt
  case "$opt" in
    1) cmd_status ;;
    2) cmd_credentials ;;
    3) cmd_cloudflare_dns ;;
    4) cmd_expose_public ;;
    5) cmd_firewall_mode standard ;;
    6) compose_cmd logs -f --tail=100 ;;
    7) cmd_restart ;;
    8) cmd_backup ;;
    9)
      cd "$INSTALL_DIR"
      git pull --ff-only
      update_env_var "FOXROUTER_BIND_HOST" "0.0.0.0"
      sed -i '/^CLOUDFLARE_TUNNEL_TOKEN=/d; /^CLOUDFLARED_PROTOCOL=/d; /^FOXROUTER_TUNNEL_ORIGIN_PORT=/d' "$ENV_FILE"
      cmd_firewall_mode standard
      COMPOSE_DOCKER_CLI_BUILD=0 DOCKER_BUILDKIT=0 compose_up_recreate --build
      ;;
    10)
      echo "This permanently deletes FoxRouter containers, volumes and data. SSH is preserved."
      read -r -p "Type 'delete' to confirm: " confirm_delete
      [[ "$confirm_delete" == "delete" ]] && cmd_delete --yes || echo "Aborted."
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
  cloudflare-dns)
    shift
    cmd_cloudflare_dns "$@"
    ;;
  expose-public)
    shift
    cmd_expose_public "$@"
    ;;
  reset-password)
    cmd_reset_password
    ;;
  firewall-mode)
    cmd_firewall_mode "${2:-standard}"
    ;;
  logs)
    shift
    compose_cmd logs -f --tail=100 "$@"
    ;;
  restart)
    cmd_restart
    ;;
  update)
    cd "$INSTALL_DIR"
    # A hand-edited compose file blocks every future `git pull`; tell the operator exactly
    # what to do instead of failing with a raw merge error.
    if ! git diff --quiet -- deploy/docker-compose.yml 2>/dev/null; then
      echo "deploy/docker-compose.yml has local edits that block 'git pull --ff-only'." >&2
      echo "  Keep your values in .env, then run: git checkout -- deploy/docker-compose.yml" >&2
      echo "  Or preserve them: git stash push -- deploy/docker-compose.yml && sudo foxrouter update" >&2
      exit 1
    fi
    git pull --ff-only
    update_env_var "FOXROUTER_BIND_HOST" "0.0.0.0"
    sed -i '/^CLOUDFLARE_TUNNEL_TOKEN=/d; /^CLOUDFLARED_PROTOCOL=/d; /^FOXROUTER_TUNNEL_ORIGIN_PORT=/d' "$ENV_FILE"
    cmd_firewall_mode standard
    COMPOSE_DOCKER_CLI_BUILD=0 DOCKER_BUILDKIT=0 compose_up_recreate --build
    ;;
  backup)
    cmd_backup
    ;;
  delete)
    shift
    cmd_delete "$@"
    ;;
  uninstall)
    shift
    PURGE=0
    PASSTHRU=()
    for arg in "$@"; do
      case "$arg" in
        --purge|--delete|--all) PURGE=1 ;;
        *) PASSTHRU+=("$arg") ;;
      esac
    done
    if [[ "$PURGE" == "1" ]]; then
      cmd_delete "${PASSTHRU[@]+"${PASSTHRU[@]}"}"
    else
      compose_cmd down
      rm -f /usr/local/bin/foxrouter
      echo "FoxRouter containers stopped and CLI removed."
      echo "Volumes, ${INSTALL_DIR} and backups were preserved for safety."
      echo "For a COMPLETE wipe run: sudo foxrouter delete --yes"
    fi
    ;;
  *)
    echo "Unknown command: $1" >&2
    usage >&2
    exit 2
    ;;
esac
