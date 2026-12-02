#!/usr/bin/env bash
# ==============================================================================
# FirefoxProxyRouter — Complete Uninstall / Delete Script
#
# Safely and completely removes a FoxRouter installation from an Ubuntu/Debian VPS:
#   - All FoxRouter containers (foxrouter-panel, foxrouter-firefox-core,
#     foxrouter-xui, foxrouter-cloudflared) including any leftover project containers
#   - All Docker Compose named volumes (panel_data, firefox_core_data, xui_db, xui_certs)
#   - All built FoxRouter Docker images
#   - /opt/foxrouter (configs, .env, x-ui.db, generated certificates)
#   - /usr/local/bin/foxrouter management CLI
#   - /etc/sysctl.d/99-foxrouter-bbr.conf (BBR tuning)
#   - FoxRouter UFW rules (panel / proxy ports) while PRESERVING SSH
#
# Usage:
#   sudo bash deploy/delete.sh              # interactive confirmation
#   sudo bash deploy/delete.sh --yes        # non-interactive (recommended for automation)
#   sudo bash deploy/delete.sh --dry-run    # print every action without changing anything
#   sudo bash deploy/delete.sh --keep-images --keep-volumes   # selective cleanup
#   sudo bash deploy/delete.sh --ssh-port 2222                # preserve custom SSH port
#
# Alias: deploy/uninstall.sh -> deploy/delete.sh
# ==============================================================================

set -euo pipefail

APP_NAME="FirefoxProxyRouter"
INSTALL_DIR="${FOXROUTER_INSTALL_DIR:-/opt/foxrouter}"
SSH_PORT="${FOXROUTER_SSH_PORT:-22}"
SSH_PORT_EXPLICIT="${FOXROUTER_SSH_PORT:+1}"
SSH_PORT_EXPLICIT="${SSH_PORT_EXPLICIT:-0}"
ASSUME_YES="${FOXROUTER_DELETE_YES:-0}"
DRY_RUN="${FOXROUTER_DRY_RUN:-0}"
KEEP_IMAGES="${FOXROUTER_KEEP_IMAGES:-0}"
KEEP_VOLUMES="${FOXROUTER_KEEP_VOLUMES:-0}"
KEEP_UFW="${FOXROUTER_KEEP_UFW:-0}"

CONTAINER_NAMES=(
  "foxrouter-cloudflared"
  "foxrouter-nginx"
  "foxrouter-panel"
  "foxrouter-firefox-core"
  "foxrouter-xui"
)

VOLUME_SUFFIXES=(
  "panel_data"
  "firefox_core_data"
  "xui_db"
  "xui_certs"
)

IMAGE_PATTERNS=(
  "firefox-proxy-router*"
  "foxrouter*"
)

SYSCTL_FILES=(
  "/etc/sysctl.d/99-foxrouter-bbr.conf"
)

PANEL_PORTS=(
  "3000"
)

usage() {
  cat <<EOF
Usage: sudo bash delete.sh [options]

Completely removes ${APP_NAME} containers, volumes, images, install dir and UFW rules.
SSH (port ${SSH_PORT}) is always preserved.

Options:
  -y, --yes             Skip the interactive confirmation prompt
  --dry-run             Show every command that would run; change nothing
  --install-dir <dir>   Installation directory (default: ${INSTALL_DIR})
  --ssh-port <port>     SSH port that must stay open in UFW (default: ${SSH_PORT})
  --keep-images         Do not remove ${APP_NAME} Docker images
  --keep-volumes        Do not remove ${APP_NAME} Docker volumes (keeps accounts/db)
  --keep-ufw            Do not touch UFW rules
  -h, --help            Show this help text
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    -y|--yes)
      ASSUME_YES="1"
      shift
      ;;
    --dry-run)
      DRY_RUN="1"
      shift
      ;;
    --install-dir)
      INSTALL_DIR="$2"
      shift 2
      ;;
    --ssh-port)
      SSH_PORT="$2"
      SSH_PORT_EXPLICIT="1"
      shift 2
      ;;
    --keep-images)
      KEEP_IMAGES="1"
      shift
      ;;
    --keep-volumes)
      KEEP_VOLUMES="1"
      shift
      ;;
    --keep-ufw)
      KEEP_UFW="1"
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

if [[ "$SSH_PORT_EXPLICIT" != "1" ]]; then
  for env_file in "${INSTALL_DIR}/.env" "${INSTALL_DIR}/deploy/.env"; do
    if [[ -f "$env_file" ]]; then
      configured_port="$(sed -n 's/^FOXROUTER_SSH_PORT=//p' "$env_file" | tail -n 1)"
      if [[ "$configured_port" =~ ^[0-9]{1,5}$ ]]; then
        SSH_PORT="$configured_port"
        break
      fi
    fi
  done
fi

run() {
  if [[ "$DRY_RUN" == "1" ]]; then
    echo "  [dry-run] $*"
    return 0
  fi
  "$@"
}

run_shell() {
  if [[ "$DRY_RUN" == "1" ]]; then
    echo "  [dry-run] $*"
    return 0
  fi
  bash -c "$*"
}

section() {
  echo ""
  echo "--- $1"
}

echo "======================================================================"
echo "  ${APP_NAME} — Complete Delete / Uninstall"
echo "======================================================================"
echo "  Install directory : ${INSTALL_DIR}"
echo "  SSH port (kept)   : ${SSH_PORT}"
if [[ "$KEEP_VOLUMES" == "1" ]]; then
  echo "  Volumes           : PRESERVED (--keep-volumes)"
else
  echo "  Volumes           : WILL BE DELETED (accounts, db, certs)"
fi
if [[ "$KEEP_IMAGES" == "1" ]]; then
  echo "  Images            : preserved (--keep-images)"
else
  echo "  Images            : will be removed"
fi
if [[ "$DRY_RUN" == "1" ]]; then
  echo "  Mode              : DRY-RUN (no changes will be made)"
fi
echo "======================================================================"

if [[ "$DRY_RUN" != "1" ]]; then
  if [[ "${EUID:-$(id -u)}" -ne 0 ]]; then
    echo "Error: Please run the delete script as root (sudo bash deploy/delete.sh)" >&2
    exit 1
  fi

  if [[ "$ASSUME_YES" != "1" ]]; then
    if [[ ! -t 0 ]]; then
      echo "Error: no TTY for confirmation. Re-run with --yes." >&2
      exit 1
    fi
    echo ""
    echo "  THIS WILL PERMANENTLY DELETE ALL FOXROUTER DATA (accounts, x-ui.db, .env)."
    echo "  Type 'delete' to confirm, anything else aborts:"
    read -r -p "> " confirm_word
    if [[ "$confirm_word" != "delete" ]]; then
      echo "Aborted. Nothing was changed."
      exit 0
    fi
  fi
fi

# ---------------------------------------------------------------------------
# 1) Stop + remove containers (Compose first, then any leftover container)
# ---------------------------------------------------------------------------
section "Stopping & removing FoxRouter containers"

if [[ -f "${INSTALL_DIR}/deploy/docker-compose.yml" ]] && command -v docker >/dev/null 2>&1; then
  run_shell "cd '${INSTALL_DIR}' && docker compose -f deploy/docker-compose.yml down --remove-orphans || true"
fi

if command -v docker >/dev/null 2>&1; then
  for name in "${CONTAINER_NAMES[@]}"; do
    if [[ "$DRY_RUN" == "1" ]] || docker ps -a --format '{{.Names}}' | grep -qx "$name"; then
      run docker rm -f "$name" >/dev/null 2>&1 || true
    fi
  done

  # Catch containers created with a different project prefix (e.g. firefox-proxy-router_*)
  if [[ "$DRY_RUN" == "1" ]]; then
    echo "  [dry-run] docker ps -aq --filter label=com.docker.compose.project=firefox-proxy-router | xargs -r docker rm -f"
  else
    leftover_ids="$(docker ps -aq --filter label=com.docker.compose.project=firefox-proxy-router 2>/dev/null || true)"
    if [[ -n "$leftover_ids" ]]; then
      # shellcheck disable=SC2086
      docker rm -f $leftover_ids >/dev/null 2>&1 || true
    fi
  fi
else
  echo "  Docker not installed — skipping container removal."
fi

# ---------------------------------------------------------------------------
# 2) Remove named Docker volumes
# ---------------------------------------------------------------------------
section "Removing Docker volumes"

if [[ "$KEEP_VOLUMES" == "1" ]]; then
  echo "  Skipped (--keep-volumes)."
elif command -v docker >/dev/null 2>&1; then
  for suffix in "${VOLUME_SUFFIXES[@]}"; do
    if [[ "$DRY_RUN" == "1" ]]; then
      echo "  [dry-run] docker volume rm -f firefox-proxy-router_${suffix} foxrouter_${suffix} ${suffix}"
    else
      for candidate in "firefox-proxy-router_${suffix}" "foxrouter_${suffix}" "${suffix}"; do
        docker volume rm -f "$candidate" >/dev/null 2>&1 || true
      done
    fi
  done
else
  echo "  Docker not installed — skipping volume removal."
fi

# ---------------------------------------------------------------------------
# 3) Remove FoxRouter images
# ---------------------------------------------------------------------------
section "Removing Docker images"

if [[ "$KEEP_IMAGES" == "1" ]]; then
  echo "  Skipped (--keep-images)."
elif command -v docker >/dev/null 2>&1; then
  for pattern in "${IMAGE_PATTERNS[@]}"; do
    if [[ "$DRY_RUN" == "1" ]]; then
      echo "  [dry-run] docker images --format '{{.Repository}}:{{.Tag}}' | grep -E '^(${pattern})' | xargs -r docker rmi -f"
    else
      image_list="$(docker images --format '{{.Repository}}:{{.Tag}}' 2>/dev/null | grep -E "^(${pattern}):" || true)"
      if [[ -n "$image_list" ]]; then
        while IFS= read -r img; do
          [[ -z "$img" ]] && continue
          docker rmi -f "$img" >/dev/null 2>&1 || true
        done <<< "$image_list"
      fi
    fi
  done
  echo "  Pruning dangling layers from removed builds..."
  run docker image prune -f >/dev/null 2>&1 || true
else
  echo "  Docker not installed — skipping image removal."
fi

# ---------------------------------------------------------------------------
# 4) Remove the management CLI, install dir and sysctl tuning
# ---------------------------------------------------------------------------
section "Removing files"

if [[ -f /usr/local/bin/foxrouter ]]; then
  run rm -f /usr/local/bin/foxrouter
  echo "  Removed /usr/local/bin/foxrouter"
else
  echo "  /usr/local/bin/foxrouter not present."
fi

if [[ -d "$INSTALL_DIR" ]]; then
  run rm -rf "$INSTALL_DIR"
  echo "  Removed ${INSTALL_DIR}"
else
  echo "  ${INSTALL_DIR} not present."
fi

for sysctl_file in "${SYSCTL_FILES[@]}"; do
  if [[ -f "$sysctl_file" ]]; then
    run rm -f "$sysctl_file"
    echo "  Removed ${sysctl_file}"
  fi
done
if [[ "$DRY_RUN" != "1" ]] && command -v sysctl >/dev/null 2>&1; then
  sysctl --system >/dev/null 2>&1 || true
fi

# ---------------------------------------------------------------------------
# 5) Remove FoxRouter UFW rules, always keeping SSH
# ---------------------------------------------------------------------------
section "Cleaning UFW rules (SSH port ${SSH_PORT} preserved)"

if [[ "$KEEP_UFW" == "1" ]]; then
  echo "  Skipped (--keep-ufw)."
elif ! command -v ufw >/dev/null 2>&1; then
  echo "  UFW not installed — skipping firewall cleanup."
else
  if [[ "$DRY_RUN" == "1" ]]; then
    echo "  [dry-run] ufw show added | delete FoxRouter panel/proxy/Cloudflare rules (keep ${SSH_PORT}/tcp)"
  else
    # Make absolutely sure SSH stays reachable before removing anything.
    ufw allow "${SSH_PORT}/tcp" >/dev/null 2>&1 || true

    remove_ufw_rule_if_present() {
      local rule="$1"
      # `ufw status numbered` lists "N  rule  # comment"; delete last match first.
      local numbers
      numbers="$(ufw status numbered 2>/dev/null | grep -F -- "$rule" | sed -E 's/^\[ *([0-9]+)\].*/\1/' | sort -rn || true)"
      for num in $numbers; do
        [[ "$num" =~ ^[0-9]+$ ]] || continue
        ufw --force delete "$num" >/dev/null 2>&1 || true
      done
    }

    remove_ufw_rule_if_present "FoxRouter"
    remove_ufw_rule_if_present "foxrouter"

    for port in "${PANEL_PORTS[@]}"; do
      remove_ufw_rule_if_present "${port}/tcp"
      remove_ufw_rule_if_present "${port}"
    done

    # Remove Cloudflare-only allow rules created by the tunnel profile.
    for cidr in \
      "173.245.48.0/20" "103.21.244.0/22" "103.22.200.0/22" "103.31.4.0/22" \
      "141.101.64.0/18" "108.162.192.0/18" "190.93.240.0/20" "188.114.96.0/20" \
      "197.234.240.0/22" "198.41.128.0/17" "162.158.0.0/15" "104.16.0.0/13" \
      "104.24.0.0/14" "172.64.0.0/13" "131.0.72.0/22"; do
      remove_ufw_rule_if_present "$cidr"
    done

    # Verify SSH survives, and re-add if a broad delete removed it.
    if ! ufw status 2>/dev/null | grep -Eq "^${SSH_PORT}(/tcp)?[[:space:]]+ALLOW"; then
      ufw allow "${SSH_PORT}/tcp" >/dev/null 2>&1 || true
    fi
    echo "  UFW rules cleaned; ${SSH_PORT}/tcp remains ALLOW."
  fi
fi

echo ""
echo "======================================================================"
if [[ "$DRY_RUN" == "1" ]]; then
  echo "  DRY-RUN complete — nothing was changed."
else
  echo "  ${APP_NAME} has been completely removed."
fi
echo "  SSH (port ${SSH_PORT}) is untouched."
echo "  Reinstall anytime with: sudo bash deploy/install.sh"
echo "======================================================================"
