#!/usr/bin/env bash
# All checks, same as CI. Run from anywhere.
set -euo pipefail
cd "$(dirname "$0")/.."
scripts/check-version.sh >/dev/null
npm run lint
npm run typecheck
npm run test:ui
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
# The browser side of adomap-wasm builds for wasm32 only: check it there too.
if [ ! -d "$(rustc --print sysroot)/lib/rustlib/wasm32-unknown-unknown" ]; then
  echo "ci-checks: the Rust target wasm32-unknown-unknown is not installed (rustup target add wasm32-unknown-unknown)" >&2
  exit 1
fi
cargo clippy -p adomap-wasm --target wasm32-unknown-unknown -- -D warnings
cargo test --workspace
echo "ci-checks: all passed"
