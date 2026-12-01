#!/usr/bin/env bash
# Remote bootstrap for a COMPLETE FoxRouter uninstall; deletion logic lives in deploy/delete.sh.
# Usage: sudo bash delete.sh [--yes] [--dry-run]
set -euo pipefail

if [[ ${EUID} -ne 0 && ${1:-} != --dry-run && ${1:-} != --help && ${1:-} != -h ]]; then
  echo 'Run this delete script with sudo (or as root). For an unprivileged dry run, pass --dry-run first.' >&2
  exit 1
fi

for tool in curl tar; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "Missing prerequisite: $tool. Install it with sudo apt-get install $tool." >&2
    exit 1
  fi
done

work_dir=$(mktemp -d)
trap 'rm -rf -- "$work_dir"' EXIT
archive_url='https://codeload.github.com/vhdrjb/FirefoxProxyRouter/tar.gz/refs/heads/main'

curl -fsSL --retry 3 -o "$work_dir/source.tar.gz" "$archive_url"
mkdir "$work_dir/source"
tar -xzf "$work_dir/source.tar.gz" --strip-components=1 --no-same-owner -C "$work_dir/source"
bash "$work_dir/source/deploy/delete.sh" "$@"
