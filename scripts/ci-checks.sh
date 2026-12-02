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
cargo test --workspace
echo "ci-checks: all passed"
