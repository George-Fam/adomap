#!/usr/bin/env bash
# End-to-end test of the web extension without a browser: builds adomap-wasm with wasm-bindgen
# into a private temp directory and the adomap-mock binary, then runs src/ext/extension.e2e.test.ts
# (the wasm bridge + the extension client + the fake SDK host, against the mock with a Bearer
# token). Run from anywhere.
# Needs: wasm32-unknown-unknown target, wasm-bindgen CLI (same version as Cargo.lock), npm deps.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."

want=$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/"/, "", $3); print $3; exit }' Cargo.lock)
have=$(wasm-bindgen --version 2>/dev/null | awk '{print $2}' || true)
if [[ -z "$have" ]]; then
  echo "e2e-ext: wasm-bindgen CLI not found. Install it: cargo install wasm-bindgen-cli --version $want --locked" >&2
  exit 1
fi
if [[ "$have" != "$want" ]]; then
  echo "e2e-ext: wasm-bindgen CLI is $have, Cargo.lock needs $want" >&2
  exit 1
fi

target_dir=$(cargo metadata --format-version 1 --no-deps |
  node -e 'let b = ""; process.stdin.on("data", (d) => (b += d)).on("end", () => console.log(JSON.parse(b).target_directory))')
mkdir -p "$target_dir"
tmp=$(mktemp -d "$target_dir/e2e-ext.XXXXXX")
trap 'command rm -rf "$tmp"' EXIT

echo "e2e-ext: building adomap-wasm and adomap-mock"
cargo build -p adomap-wasm --target wasm32-unknown-unknown --release --locked
cargo build -p adomap-mock --locked
wasm-bindgen --target web --out-dir "$tmp/pkg" --out-name adomap_wasm \
  "$target_dir/wasm32-unknown-unknown/release/adomap_wasm.wasm"

echo "e2e-ext: running the test"
ADOMAP_E2E_PKG="$tmp/pkg" ADOMAP_E2E_MOCK_BIN="$target_dir/debug/adomap-mock" \
  npx --no-install vitest run src/ext/extension.e2e.test.ts

# The hub bundle builds from the same package, emits the .wasm as a file, and holds nothing of
# the fake host (its synthetic token) that the dev page uses.
echo "e2e-ext: building the hub page"
ADOMAP_WASM_PKG="$tmp/pkg" npx --no-install vite build --config vite.ext.config.ts \
  --outDir "$tmp/dist-ext" --emptyOutDir --logLevel warn
[[ -f "$tmp/dist-ext/wasm/adomap_wasm_bg.wasm" ]] || { echo "e2e-ext: .wasm was not emitted as a file" >&2; exit 1; }
token=$(sed -n "s/^export const TOKEN = '\(.*\)';$/\1/p" src/ext/testing.ts)
[[ -n "$token" ]] || { echo "e2e-ext: TOKEN not found in src/ext/testing.ts" >&2; exit 1; }
if grep -rqF "$token" "$tmp/dist-ext"; then
  echo "e2e-ext: the hub bundle contains the fake SDK host" >&2
  exit 1
fi
echo "e2e-ext: passed"
