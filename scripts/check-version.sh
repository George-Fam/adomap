#!/usr/bin/env bash
# Checks that every file that carries the app version agrees.
# Usage: scripts/check-version.sh [X.Y.Z]
# With an argument, the files must also equal it. Prints the version.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."

cargo_toml=$(awk '/^\[package\]/ { p = 1; next } /^\[/ { p = 0 } p && /^version *=/ { gsub(/"/, "", $3); print $3; exit }' src-tauri/Cargo.toml)
cargo_lock=$(awk '/^name = "adomap"$/ { getline; gsub(/"/, "", $3); print $3; exit }' Cargo.lock)
package_json=$(node -p "require('./package.json').version")
lock_root=$(node -p "require('./package-lock.json').version")
lock_pkg=$(node -p "require('./package-lock.json').packages[''].version")

crate_version() {
  awk '/^\[package\]/ { p = 1; next } /^\[/ { p = 0 } p && /^version *=/ { gsub(/"/, "", $3); print $3; exit }' "$1"
}
lock_version() {
  awk -v n="$1" '$0 == "name = \"" n "\"" { getline; gsub(/"/, "", $3); print $3; exit }' Cargo.lock
}
core_toml=$(crate_version crates/adomap-core/Cargo.toml)
wasm_toml=$(crate_version crates/adomap-wasm/Cargo.toml)
core_lock=$(lock_version adomap-core)
wasm_lock=$(lock_version adomap-wasm)
ext_manifest=$(node -p "require('./extension/vss-extension.json').version")
ext_package=$(node -p "require('./extension/package.json').version")
ext_lock_root=$(node -p "require('./extension/package-lock.json').version")
ext_lock_pkg=$(node -p "require('./extension/package-lock.json').packages[''].version")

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
check crates/adomap-wasm/Cargo.toml "$wasm_toml"
check "Cargo.lock (adomap-core)" "$core_lock"
check "Cargo.lock (adomap-wasm)" "$wasm_lock"
check extension/vss-extension.json "$ext_manifest"
check extension/package.json "$ext_package"
check extension/package-lock.json "$ext_lock_root"
check "extension/package-lock.json (root package)" "$ext_lock_pkg"
[[ $fail -eq 0 ]] || exit 1
if [[ ! "$want" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
  echo "check-version: '$want' is not X.Y.Z" >&2
  exit 1
fi
echo "$want"
