#!/usr/bin/env bash
# Builds the web extension package (.vsix). Does not sign or upload.
# Usage: scripts/build-vsix.sh [--no-pack | --wasm-only]
#   --no-pack     stop after the Vite build (dist-ext/)
#   --wasm-only   stop after the wasm package (extension/pkg/), e.g. for `npm run ext:dev`
# Env:
#   ADOMAP_PUBLISHER  publisher id written into the package (overrides the manifest publisher, for test builds)
#   VSIX_OUT          output directory (default: extension/out)
# Needs: wasm32-unknown-unknown target, wasm-bindgen CLI (same version as Cargo.lock), npm.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."

pack=1
wasm_only=0
case "${1:-}" in
  --no-pack) pack=0 ;;
  --wasm-only) wasm_only=1 ;;
  "") ;;
  *) echo "usage: scripts/build-vsix.sh [--no-pack | --wasm-only]" >&2; exit 2 ;;
esac

want=$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/"/, "", $3); print $3; exit }' Cargo.lock)
[[ -n "$want" ]] || { echo "build-vsix: wasm-bindgen not found in Cargo.lock" >&2; exit 1; }
if ! command -v wasm-bindgen >/dev/null 2>&1; then
  echo "build-vsix: wasm-bindgen CLI not found. Install the exact version: cargo install wasm-bindgen-cli --version $want --locked" >&2
  exit 1
fi
have=$(wasm-bindgen --version | awk '{print $2}')
if [[ "$have" != "$want" ]]; then
  echo "build-vsix: wasm-bindgen CLI is $have, Cargo.lock needs $want. Install it: cargo install wasm-bindgen-cli --version $want --locked --force" >&2
  exit 1
fi

echo "build-vsix: building adomap-wasm"
cargo build -p adomap-wasm --target wasm32-unknown-unknown --release --locked
rm -rf extension/pkg
wasm-bindgen --target web --out-dir extension/pkg --out-name adomap_wasm \
  "${CARGO_TARGET_DIR:-target}/wasm32-unknown-unknown/release/adomap_wasm.wasm"
if [[ $wasm_only -eq 1 ]]; then
  echo "build-vsix: built extension/pkg/"
  exit 0
fi

echo "build-vsix: building the page"
npx --no-install vite build --config vite.ext.config.ts

# Fail on any <script> without a src attribute that has a non-empty body, across lines.
node -e '
  const fs = require("fs");
  let bad = false;
  for (const f of process.argv.slice(1)) {
    for (const m of fs.readFileSync(f, "utf8").matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
      if (!/\bsrc\s*=/i.test(m[1]) && m[2].trim() !== "") { console.error(`build-vsix: inline script in ${f}`); bad = true; }
    }
  }
  process.exit(bad ? 1 : 0);
' dist-ext/*.html
[[ -f dist-ext/wasm/adomap_wasm_bg.wasm ]] || { echo "build-vsix: .wasm was not emitted as a file" >&2; exit 1; }

if [[ $pack -eq 0 ]]; then
  echo "build-vsix: built dist-ext/ (not packed)"
  exit 0
fi

if [[ ! -x extension/node_modules/.bin/tfx ]]; then
  echo "build-vsix: tfx-cli missing. Run: npm ci --prefix extension" >&2
  exit 1
fi

cp LICENSE extension/LICENSE # tfx reads content files from its root only
out="${VSIX_OUT:-extension/out}"
mkdir -p "$out"
args=(extension create --root extension --manifest-globs vss-extension.json --output-path "$out" --no-prompt)
if [[ -n "${ADOMAP_PUBLISHER:-}" ]]; then
  args+=(--publisher "$ADOMAP_PUBLISHER")
fi
extension/node_modules/.bin/tfx "${args[@]}"
ls -1 "$out"/*.vsix
