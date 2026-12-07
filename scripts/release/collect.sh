#!/usr/bin/env bash
# Release workflow, build jobs (steps in build.yml): copies the built packages to release-assets/ under stable names.
# Usage: scripts/release/collect.sh windows|linux|macos <arch> <target-triple>
set -euo pipefail
cd "$(dirname "$0")/../.."

os="$1" arch="$2" target="$3"
bundle="target/$target/release/bundle"
mkdir -p release-assets

# Bash 3.2 (macOS) has no mapfile; an unquoted glob with nullglob does the same.
shopt -s nullglob
one() {
  local matches=($1)
  if [[ ${#matches[@]} -ne 1 ]]; then
    echo "::error::Expected exactly one file for $1, found ${#matches[@]}."
    exit 1
  fi
  cp "${matches[0]}" "release-assets/$2"
}

case "$os" in
  windows)
    one "$bundle/nsis/*-setup.exe" "adomap-windows-$arch-setup.exe"
    ;;
  linux)
    one "$bundle/deb/*.deb" "adomap-linux-$arch.deb"
    one "$bundle/rpm/*.rpm" "adomap-linux-$arch.rpm"
    one "$bundle/appimage/*.AppImage" "adomap-linux-$arch.AppImage"
    ;;
  macos)
    one "$bundle/dmg/*.dmg" "adomap-macos-$arch.dmg"
    ;;
  *)
    echo "usage: scripts/release/collect.sh windows|linux|macos <arch> <target-triple>" >&2
    exit 2
    ;;
esac
