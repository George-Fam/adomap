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

# adomap-cli is bundled from outside the app's crate (externalBin): fail if a package lacks it.
holds_cli() {
  if ! grep -qxF -- "$2" <<<"$3"; then
    echo "::error::$1 does not hold $2."
    exit 1
  fi
}

# Tauri adds a ready-made plugin to the deb and the rpm. The licence texts packed beside it are for one version of it.
gst_plugin() {
  local so=usr/lib/adomap/gstreamer-1.0/libgsttauriasset.so tmp
  tmp=$(mktemp -d)
  dpkg-deb -x "release-assets/$1" "$tmp"
  if [[ -f "$tmp/$so" ]]; then
    node scripts/licenses/gstPlugin.js "$arch" "$tmp/$so"
  else
    echo "::warning::$1 does not hold $so any more. Its licence texts can go: see scripts/licenses/gstPlugin.js."
  fi
  rm -rf "$tmp"
}

case "$os" in
  windows)
    one "$bundle/nsis/*-setup.exe" "adomap-windows-$arch-setup.exe"
    ;;
  linux)
    one "$bundle/deb/*.deb" "adomap-linux-$arch.deb"
    one "$bundle/rpm/*.rpm" "adomap-linux-$arch.rpm"
    one "$bundle/appimage/*.AppImage" "adomap-linux-$arch.AppImage"
    holds_cli "adomap-linux-$arch.deb" usr/bin/adomap-cli \
      "$(dpkg-deb --fsys-tarfile "release-assets/adomap-linux-$arch.deb" | tar -t | sed 's|^\./||')"
    holds_cli "adomap-linux-$arch.rpm" /usr/bin/adomap-cli "$(rpm -qlp "release-assets/adomap-linux-$arch.rpm")"
    gst_plugin "adomap-linux-$arch.deb"
    node scripts/licenses/appImage.js check "release-assets/adomap-linux-$arch.AppImage"
    ;;
  macos)
    one "$bundle/dmg/*.dmg" "adomap-macos-$arch.dmg"
    # Tauri deletes adomap.app once the dmg is built: look inside the dmg.
    mnt=$(mktemp -d)
    hdiutil attach -readonly -nobrowse -mountpoint "$mnt" "release-assets/adomap-macos-$arch.dmg" >/dev/null
    files=$(cd "$mnt" && find adomap.app/Contents/MacOS -type f) || true
    hdiutil detach "$mnt" >/dev/null
    holds_cli "adomap-macos-$arch.dmg" adomap.app/Contents/MacOS/adomap-cli "$files"
    ;;
  *)
    echo "usage: scripts/release/collect.sh windows|linux|macos <arch> <target-triple>" >&2
    exit 2
    ;;
esac
