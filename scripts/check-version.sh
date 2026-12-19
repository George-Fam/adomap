#!/usr/bin/env bash
# Checks that every file that carries the app version agrees.
# Usage: scripts/check-version.sh [X.Y.Z]
# With an argument, the files must also equal it. Prints the version.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."
# shellcheck source=scripts/lib.sh
source scripts/lib.sh

cargo_toml=$(crate_version src-tauri/Cargo.toml)
cargo_lock=$(lock_version adomap)
package_json=$(node -p "require('./package.json').version")
lock_root=$(node -p "require('./package-lock.json').version")
lock_pkg=$(node -p "require('./package-lock.json').packages[''].version")

core_toml=$(crate_version crates/adomap-core/Cargo.toml)
app_toml=$(crate_version crates/adomap-app/Cargo.toml)
cli_toml=$(crate_version crates/adomap-cli/Cargo.toml)
wasm_toml=$(crate_version crates/adomap-wasm/Cargo.toml)
core_lock=$(lock_version adomap-core)
app_lock=$(lock_version adomap-app)
cli_lock=$(lock_version adomap-cli)
wasm_lock=$(lock_version adomap-wasm)
ext_manifest=$(node -p "require('./extension/vss-extension.json').version")
ext_package=$(node -p "require('./extension/package.json').version")
ext_lock_root=$(node -p "require('./extension/package-lock.json').version")
ext_lock_pkg=$(node -p "require('./extension/package-lock.json').packages[''].version")
mcp_package=$(node -p "require('./mcp/package.json').version")
mcp_lock_root=$(node -p "require('./mcp/package-lock.json').version")
mcp_lock_pkg=$(node -p "require('./mcp/package-lock.json').packages[''].version")

want="${1:-$cargo_toml}"
fail=0
check() {
  if [[ "$2" != "$want" ]]; then
    echo "check-version: $1 has '$2', expected '$want'" >&2
    fail=1
  fi
}
check src-tauri/Cargo.toml "$cargo_toml"
check Cargo.lock "$cargo_lock"
check package.json "$package_json"
check package-lock.json "$lock_root"
check "package-lock.json (root package)" "$lock_pkg"
check crates/adomap-core/Cargo.toml "$core_toml"
check crates/adomap-app/Cargo.toml "$app_toml"
check crates/adomap-cli/Cargo.toml "$cli_toml"
check crates/adomap-wasm/Cargo.toml "$wasm_toml"
check "Cargo.lock (adomap-core)" "$core_lock"
check "Cargo.lock (adomap-app)" "$app_lock"
check "Cargo.lock (adomap-cli)" "$cli_lock"
check "Cargo.lock (adomap-wasm)" "$wasm_lock"
check extension/vss-extension.json "$ext_manifest"
check extension/package.json "$ext_package"
check extension/package-lock.json "$ext_lock_root"
check "extension/package-lock.json (root package)" "$ext_lock_pkg"
check mcp/package.json "$mcp_package"
check mcp/package-lock.json "$mcp_lock_root"
check "mcp/package-lock.json (root package)" "$mcp_lock_pkg"
[[ $fail -eq 0 ]] || exit 1
if [[ ! "$want" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "check-version: '$want' is not X.Y.Z" >&2
  exit 1
fi
echo "$want"
