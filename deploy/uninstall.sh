#!/usr/bin/env bash
# ==============================================================================
# FirefoxProxyRouter — Uninstall alias
#
# Thin wrapper around deploy/delete.sh so both names behave identically:
#   sudo bash deploy/uninstall.sh --yes
# ==============================================================================
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
exec bash "${SCRIPT_DIR}/delete.sh" "$@"
