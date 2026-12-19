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
    ;;
  *)
    build "$target"
    cp "target/$target/release/adomap-cli" "$out/adomap-cli-$target"
    ;;
esac
ls -l "$out"
