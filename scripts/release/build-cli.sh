#!/usr/bin/env bash
# Release workflow, build jobs (steps in build.yml): builds adomap-cli from its own crate (crates/adomap-cli, no
# Tauri) and stages it where src-tauri/tauri.adomap-cli.conf.json makes Tauri bundle it next to the app:
# src-tauri/binaries/adomap-cli-<target triple>[.exe]. Tauri drops the triple when it packs the file.
# Usage: scripts/release/build-cli.sh <target-triple> [<rust targets>]
# <rust targets>: for universal-apple-darwin only, the comma-separated targets it is built from.
set -euo pipefail
cd "$(dirname "$0")/../.."

target="${1:?usage: scripts/release/build-cli.sh <target-triple> [<rust targets>]}"
parts="${2:-}"
out=src-tauri/binaries
mkdir -p "$out"
# Packed with the app (src-tauri/tauri.adomap-cli.conf.json) and in the portable zip.
node scripts/licenses/rustLibrary.js "$out"

build() {
  cargo build -p adomap-cli --release --locked --target "$1"
}

case "$target" in
  universal-apple-darwin)
    IFS=, read -r -a triples <<<"$parts"
    if [[ ${#triples[@]} -lt 2 ]]; then
      echo "::error::universal-apple-darwin needs the targets it is built from, e.g. aarch64-apple-darwin,x86_64-apple-darwin."
      exit 1
    fi
    inputs=()
    for t in "${triples[@]}"; do
      build "$t"
      # tauri-build looks for the file of each architecture it compiles the app for.
      cp "target/$t/release/adomap-cli" "$out/adomap-cli-$t"
      inputs+=("target/$t/release/adomap-cli")
    done
    # The bundler packs the universal one.
    lipo -create -output "$out/adomap-cli-$target" "${inputs[@]}"
    ;;
  *windows*)
    build "$target"
    cp "target/$target/release/adomap-cli.exe" "$out/adomap-cli-$target.exe"
    # The import table stores DLL names as plain ASCII, so grep catches dynamic VC++ runtime links
    # in this staged binary (used in both the installer and the portable zip).
    if LC_ALL=C grep -aqiE '(vcruntime|msvcp|concrt|vccorlib)[0-9]+[a-z0-9_]*\.dll' "$out/adomap-cli-$target.exe"; then
      echo "::error::adomap-cli-$target.exe links the Visual C++ runtime dynamically; keep static linking enabled in crates/adomap-cli/build.rs."
      exit 1
    fi
    ;;
  *)
    build "$target"
    cp "target/$target/release/adomap-cli" "$out/adomap-cli-$target"
    # Packed into the AppImage as /usr.
    node scripts/licenses/appImage.js stage "$out/appimage"
    ;;
esac
ls -l "$out"
