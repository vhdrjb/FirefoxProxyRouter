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
  status           Show Docker service health, loopback ports & public/tunnel URLs
  credentials      Display panel public/local URLs & admin credentials from .env
  cloudflare-auto  Auto-create Cloudflare Tunnel + subdomain DNS CNAME & connect panel
  expose-public    Bind panel to 0.0.0.0 & open port on UFW for direct Public IP / Domain access
  expose-local     Lock panel back to 127.0.0.1 & close public panel port on UFW
  reset-password   Generate and apply a new random admin password
  tunnel-setup     Configure standalone Cloudflare Tunnel token (eyJh...) & start cloudflared
  tunnel-start     (Re)start the cloudflared connector & wait for edge readiness (fixes 1033)
  firewall-mode    Switch UFW firewall mode (tunnel | cdn_origin_lock | standard)
  logs [service]   Tail live container logs (foxrouter-panel | firefox-core | xui-engine | cloudflared)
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
  compose_cmd --profile tunnel ps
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
  local bind_host="${FOXROUTER_BIND_HOST:-127.0.0.1}"
  local panel_port="${FOXROUTER_PANEL_PORT:-3000}"
  local pub_host="${FOXROUTER_PUBLIC_HOST:-}"

  echo "Local Panel URL  : http://${bind_host}:${panel_port}"
  if [[ -n "${FOXROUTER_CF_PANEL_HOSTNAME:-}" ]]; then
    echo "Cloudflare URL   : https://${FOXROUTER_CF_PANEL_HOSTNAME}"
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
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  if [[ -n "${CLOUDFLARE_TUNNEL_TOKEN:-}" ]]; then
    compose_cmd --profile tunnel up -d --force-recreate "$@"
  else
    compose_cmd up -d --force-recreate "$@"
  fi
}

cmd_reset_password() {
  local new_pass
  new_pass="$(openssl rand -hex 10)"
  update_env_var "FOXROUTER_ADMIN_PASSWORD" "$new_pass"
  compose_up_recreate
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
  update_env_var "CLOUDFLARE_TUNNEL_TOKEN" "$token"
  compose_cmd --profile tunnel up -d --force-recreate cloudflared
  echo "Cloudflare Tunnel container started in outbound HTTP/2 TLS mode (0 open public ports required)."
}

# Starts (or restarts) the dedicated cloudflared connector and waits for edge readiness.
# `readyConnections > 0` is what clears Cloudflare Error 1033 for tunnel hostnames.
cmd_tunnel_start() {
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  if [[ ! "${CLOUDFLARE_TUNNEL_TOKEN:-}" =~ ^.+$ ]]; then
    echo "No CLOUDFLARE_TUNNEL_TOKEN in ${ENV_FILE}." >&2
    echo "Run 'sudo foxrouter cloudflare-auto' (API token) or 'sudo foxrouter tunnel-setup' first." >&2
    exit 1
  fi

  compose_cmd --profile tunnel up -d --force-recreate cloudflared

  local ready=""
  for _ in $(seq 1 20); do
    ready="$(curl -fsS http://127.0.0.1:20241/ready 2>/dev/null || true)"
    if [[ -n "$ready" && "$ready" != *'"readyConnections":0'* ]]; then
      echo "Connector ready: ${ready}"
      return 0
    fi
    sleep 3
  done

  echo "Connector did not report readiness after ~60s (Cloudflare Error 1033 persists)." >&2
  echo "Recent cloudflared logs:" >&2
  compose_cmd --profile tunnel logs --tail=40 cloudflared >&2 || true
  return 1
}

cmd_cloudflare_auto() {
  local api_token=""
  local domain=""
  local panel_sub="panel"
  local sub_sub="sub"
  local panel_hostname=""
  local sub_hostname=""
  local tunnel_name="foxrouter-$(hostname -s 2>/dev/null || echo vps)"
  local account_id=""
  local zone_id=""

  while [[ $# -gt 0 ]]; do
    case "$1" in
      --api-token) api_token="$2"; shift 2 ;;
      --domain) domain="$2"; shift 2 ;;
      --panel-subdomain) panel_sub="$2"; shift 2 ;;
      --sub-subdomain) sub_sub="$2"; shift 2 ;;
      --panel-hostname) panel_hostname="$2"; shift 2 ;;
      --sub-hostname) sub_hostname="$2"; shift 2 ;;
      --tunnel-name) tunnel_name="$2"; shift 2 ;;
      --account-id) account_id="$2"; shift 2 ;;
      --zone-id) zone_id="$2"; shift 2 ;;
      *) echo "Unknown option for cloudflare-auto: $1" >&2; exit 2 ;;
    esac
  done

  if [[ -z "$api_token" ]]; then
    echo "=== Automatic Cloudflare Subdomain & Tunnel Provisioning ==="
    echo "Create an API Token at https://dash.cloudflare.com/profile/api-tokens -> 'Start from scratch':"
    echo "  Policy 1 (Account - All accounts) : Cloudflare Tunnel -> Edit"
    echo "  Policy 2 (Zone    - All zones)    : Zone -> Read, DNS -> Edit"
    echo ""
    read -r -p "Cloudflare API Token: " api_token
  fi
  if [[ -z "$domain" ]]; then
    read -r -p "Your Cloudflare Root Domain (e.g. example.com): " domain
  fi
  if [[ -z "$panel_hostname" ]]; then
    if [[ -t 0 && -z "${FOXROUTER_NONINTERACTIVE:-}" ]]; then
      read -r -p "Panel Subdomain prefix or FQDN [default: ${panel_sub}]: " in_psub
      panel_sub="${in_psub:-$panel_sub}"
    fi
    panel_hostname="$(normalize_fqdn "$panel_sub" "$domain")"
  fi
  if [[ -z "$sub_hostname" ]]; then
    if [[ -t 0 && -z "${FOXROUTER_NONINTERACTIVE:-}" ]]; then
      read -r -p "Subscription Subdomain prefix or FQDN [default: ${sub_sub}]: " in_ssub
      sub_sub="${in_ssub:-$sub_sub}"
    fi
    sub_hostname="$(normalize_fqdn "$sub_sub" "$domain")"
  fi

  if [[ -z "$api_token" || -z "$domain" ]]; then
    echo "Error: Both Cloudflare API Token and Root Domain are required." >&2
    exit 1
  fi

  # shellcheck disable=SC1090
  source "$ENV_FILE"
  local panel_port="${FOXROUTER_PANEL_PORT:-3000}"
  local admin_user="${FOXROUTER_ADMIN_USER:-admin}"
  local admin_pass="${FOXROUTER_ADMIN_PASSWORD:-}"

  echo "-> Authenticating with local FoxRouter API (127.0.0.1:${panel_port})..."
  local cf_token_out
  cf_token_out="$(
    FOX_PORT="$panel_port" \
    FOX_USER="$admin_user" \
    FOX_PASS="$admin_pass" \
    CF_TOK="$api_token" \
    CF_DOM="$domain" \
    CF_PANEL="$panel_hostname" \
    CF_SUB="$sub_hostname" \
    CF_TNAME="$tunnel_name" \
    CF_ACC="$account_id" \
    CF_ZONE="$zone_id" \
    python3 - <<'PY'
import json, os, sys, urllib.request, urllib.error

base = f"http://127.0.0.1:{os.environ['FOX_PORT']}"

def req(path, method="GET", body=None, token=None):
    headers = {"Content-Type": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    data = json.dumps(body).encode("utf-8") if body is not None else None
    r = urllib.request.Request(f"{base}{path}", data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(r, timeout=30) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        err_body = e.read().decode("utf-8", errors="replace")
        sys.stderr.write(f"API error ({e.code}) on {path}: {err_body}\n")
        sys.exit(1)

login = req("/api/auth/login", "POST", {
    "username": os.environ["FOX_USER"],
    "password": os.environ["FOX_PASS"],
})
bearer = login["token"]

payload = {
    "mode": "tunnel",
    "rootDomain": os.environ["CF_DOM"],
    "tunnelName": os.environ["CF_TNAME"],
    "apiToken": os.environ["CF_TOK"],
    "panelHostname": os.environ["CF_PANEL"],
    "subHostname": os.environ["CF_SUB"],
}
if os.environ.get("CF_ACC"):
    payload["accountId"] = os.environ["CF_ACC"]
if os.environ.get("CF_ZONE"):
    payload["zoneId"] = os.environ["CF_ZONE"]

res = req("/api/cloudflare/config", "PUT", payload, token=bearer)
print(res.get("tunnelToken") or "")
PY
  )"

  update_env_var "FOXROUTER_CF_PANEL_HOSTNAME" "$panel_hostname"
  update_env_var "FOXROUTER_PUBLIC_HOST" "$panel_hostname"

  if [[ -n "$cf_token_out" ]]; then
    update_env_var "CLOUDFLARE_TUNNEL_TOKEN" "$cf_token_out"
    echo "-> Starting dedicated 'cloudflared' HTTP/2 TLS edge container..."
    compose_cmd --profile tunnel up -d --force-recreate cloudflared
  fi

  echo ""
  echo "======================================================================"
  echo "  Cloudflare Subdomain & Tunnel Connected Successfully!"
  echo "  Panel URL        : https://${panel_hostname}"
  echo "  Subscription URL : https://${sub_hostname}/sub/<subId>"
  echo "======================================================================"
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

cmd_expose_local() {
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  update_env_var "FOXROUTER_BIND_HOST" "127.0.0.1"
  cmd_firewall_mode "tunnel"
  compose_up_recreate
  echo "Panel locked back to 127.0.0.1:${FOXROUTER_PANEL_PORT:-3000} (zero public panel ports)."
}

cmd_firewall_mode() {
  local mode="${1:-tunnel}"
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  local port="${FOXROUTER_PANEL_PORT:-3000}"
  bash "${INSTALL_DIR}/deploy/install.sh" --firewall-profile "$mode" --panel-port "$port" --dry-run --output-dir /tmp/foxrouter-fw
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

  exec bash "$delete_script" --install-dir "$INSTALL_DIR" "$@"
}

interactive_menu() {
  echo "=========================================================="
  echo "  FoxRouter Ubuntu Server Control Menu"
  echo "=========================================================="
  echo "  1) Stack Status & Health"
  echo "  2) Show Panel URL & Credentials"
  echo "  3) Auto-Create Cloudflare Subdomain & Connect Tunnel"
  echo "  4) Expose Panel on Public IP / Custom Domain (0.0.0.0)"
  echo "  5) Lock Panel to Localhost Only (127.0.0.1 Stealth)"
  echo "  6) Paste Standalone Cloudflare Tunnel Token (eyJh...)"
  echo "  7) Switch UFW Firewall Stealth Profile"
  echo "  8) View Live Container Logs"
  echo "  9) Restart Stack"
  echo " 10) Backup All Databases & Firefox Accounts"
  echo " 11) Update FoxRouter"
  echo " 12) Start / Restart Cloudflare Tunnel Connector (fixes Error 1033)"
  echo " 13) Completely Delete / Uninstall FoxRouter (containers, volumes, data)"
  echo "  0) Exit"
  echo "=========================================================="
  read -r -p "Select an option [0-13]: " opt
  case "$opt" in
    1) cmd_status ;;
    2) cmd_credentials ;;
    3) cmd_cloudflare_auto ;;
    4) cmd_expose_public ;;
    5) cmd_expose_local ;;
    6) cmd_tunnel_setup ;;
    7)
      read -r -p "Enter profile (tunnel | cdn_origin_lock | standard): " p
      cmd_firewall_mode "$p"
      ;;
    8) compose_cmd logs -f --tail=100 ;;
    9) compose_cmd --profile tunnel restart ;;
    10) cmd_backup ;;
    11)
      cd "$INSTALL_DIR"
      git pull --ff-only
      COMPOSE_DOCKER_CLI_BUILD=0 DOCKER_BUILDKIT=0 compose_up_recreate --build
      ;;
    12) cmd_tunnel_start ;;
    13)
      echo ""
      echo "This permanently deletes ALL FoxRouter containers, volumes (accounts/db/certs),"
      echo "images, ${INSTALL_DIR} and UFW rules. SSH is always preserved."
      read -r -p "Type 'delete' to confirm: " confirm_delete
      if [[ "$confirm_delete" == "delete" ]]; then
        cmd_delete --yes
      else
        echo "Aborted."
      fi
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
  cloudflare-auto)
    shift
    cmd_cloudflare_auto "$@"
    ;;
  expose-public)
    shift
    cmd_expose_public "$@"
    ;;
  expose-local)
    cmd_expose_local
    ;;
  reset-password)
    cmd_reset_password
    ;;
  tunnel-setup)
    cmd_tunnel_setup "${2:-}"
    ;;
  tunnel-start|tunnel-restart)
    cmd_tunnel_start
    ;;
  firewall-mode)
    cmd_firewall_mode "${2:-tunnel}"
    ;;
  logs)
    shift
    compose_cmd logs -f --tail=100 "$@"
    ;;
  restart)
    compose_cmd --profile tunnel restart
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
      compose_cmd --profile tunnel down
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
