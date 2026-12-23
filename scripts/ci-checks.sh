#!/usr/bin/env bash
# All checks, same as CI. Run from anywhere.
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/check-version.sh >/dev/null
npm run lint
# Unused files, exports and npm dependencies (knip.json), then unused Cargo dependencies.
npm run lint:unused
if ! command -v cargo-machete >/dev/null; then
  echo "ci-checks: cargo-machete is not installed (cargo install cargo-machete, or scripts/install-cargo-machete.sh DIR)" >&2
  exit 1
fi
cargo machete
# The licences of the Rust crates in every package, for all release targets (downloads the crates only they use).
node scripts/licenses/checkCrates.js
# The texts we keep for the plugin Tauri adds to the .deb and .rpm fit the Tauri CLI we have.
node scripts/licenses/gstPlugin.js
npm run typecheck
npm run test:ui
# The MCP package (mcp/, needs `npm ci --prefix mcp`): lint, typecheck, tests and the bundle.
npm run --prefix mcp check
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
# The browser side of adomap-wasm builds for wasm32 only: check it there too.
if [ ! -d "$(rustc --print sysroot)/lib/rustlib/wasm32-unknown-unknown" ]; then
  echo "ci-checks: the Rust target wasm32-unknown-unknown is not installed (rustup target add wasm32-unknown-unknown)" >&2
  exit 1
fi
cargo clippy -p adomap-wasm --target wasm32-unknown-unknown -- -D warnings
cargo test --workspace
# The web extension end to end (wasm bridge + client + fake host against adomap-mock), and its
# page bundle. Needs the wasm-bindgen CLI (scripts/install-wasm-bindgen.sh in CI).
scripts/e2e-ext.sh
# Copy-paste gate (.jscpd.json): fails when the total share of duplicated lines exceeds its threshold
# (0.29% when the gate was added in #79). Only the total is gated, not each language. Locally it also
# scans untracked files that are not gitignored, so it can be stricter than CI.
npm run --silent lint:dup
echo "ci-checks: all passed"
