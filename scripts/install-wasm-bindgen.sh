#!/usr/bin/env bash
# Installs the prebuilt wasm-bindgen CLI for Linux x86_64 into DIR, for CI. The version must match
# Cargo.lock, and the archive must match the pinned SHA-256 (the digest GitHub lists for the
# release asset). When Cargo.lock moves to another wasm-bindgen, update both values below.
# Usage: scripts/install-wasm-bindgen.sh DIR
set -euo pipefail
export LC_ALL=C
dir="${1:?usage: scripts/install-wasm-bindgen.sh DIR}"
# A relative DIR is the caller's, so resolve it before changing directory.
[[ "$dir" == /* ]] || dir="$PWD/$dir"
cd "$(dirname "$0")/.."
mkdir -p "${TMPDIR:-${RUNNER_TEMP:-target}}"

version=0.2.130
sha256=9687f3bb551b9f66f37ed32a40d7913a00f7962db653054e56857bc306c3227f

want=$(awk '/^name = "wasm-bindgen"$/ { getline; gsub(/"/, "", $3); print $3; exit }' Cargo.lock)
if [[ "$want" != "$version" ]]; then
  echo "install-wasm-bindgen: Cargo.lock needs $want, this script pins $version. Update version and sha256." >&2
  exit 1
fi

name="wasm-bindgen-$version-x86_64-unknown-linux-musl"
tmp=$(mktemp -d "${TMPDIR:-${RUNNER_TEMP:-target}}/wasm-bindgen.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/$name.tar.gz" \
  "https://github.com/wasm-bindgen/wasm-bindgen/releases/download/$version/$name.tar.gz"
echo "$sha256  $tmp/$name.tar.gz" | sha256sum -c --quiet -
tar -xzf "$tmp/$name.tar.gz" -C "$tmp" "$name/wasm-bindgen"
mkdir -p "$dir"
install -m 0755 "$tmp/$name/wasm-bindgen" "$dir/wasm-bindgen"
"$dir/wasm-bindgen" --version
