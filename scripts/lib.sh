# shellcheck shell=bash
# Helpers shared by the scripts. Source it after `cd` to the repository root; do not run it.

# The version of the package table in a Cargo.toml: crate_version PATH
crate_version() {
  awk '/^\[package\]/ { p = 1; next } /^\[/ { p = 0 } p && /^version *=/ { gsub(/"/, "", $3); print $3; exit }' "$1"
}

# The version of a package in Cargo.lock: lock_version NAME
lock_version() {
  awk -v n="$1" '$0 == "name = \"" n "\"" { getline; gsub(/"/, "", $3); print $3; exit }' Cargo.lock
}

# Fails unless the wasm-bindgen CLI on PATH is the version Cargo.lock needs: check_wasm_bindgen PREFIX
check_wasm_bindgen() {
  local who="$1" want have
  want=$(lock_version wasm-bindgen)
  [[ -n "$want" ]] || { echo "$who: wasm-bindgen not found in Cargo.lock" >&2; return 1; }
  if ! command -v wasm-bindgen >/dev/null 2>&1; then
    echo "$who: wasm-bindgen CLI not found. Install the exact version: cargo install wasm-bindgen-cli --version $want --locked" >&2
    return 1
  fi
  have=$(wasm-bindgen --version 2>/dev/null | awk '{print $2}' || true)
  if [[ "$have" != "$want" ]]; then
    echo "$who: wasm-bindgen CLI is ${have:-unknown}, Cargo.lock needs $want. Install it: cargo install wasm-bindgen-cli --version $want --locked --force" >&2
    return 1
  fi
}

# Prints cargo's target directory (honours CARGO_TARGET_DIR and the cargo config).
cargo_target_dir() {
  cargo metadata --format-version 1 --no-deps |
    node -e 'let b = ""; process.stdin.on("data", (d) => (b += d)).on("end", () => console.log(JSON.parse(b).target_directory))'
}
