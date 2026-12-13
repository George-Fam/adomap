#!/usr/bin/env bash
# Installs the prebuilt cargo-machete (unused Cargo dependencies) for Linux x86_64 into DIR, for
# CI. The archive must match the pinned SHA-256 (the digest GitHub lists for the release asset).
# To update, change both values below.
# Usage: scripts/install-cargo-machete.sh DIR
set -euo pipefail
export LC_ALL=C
dir="${1:?usage: scripts/install-cargo-machete.sh DIR}"
# A relative DIR is the caller's, so resolve it before changing directory.
[[ "$dir" == /* ]] || dir="$PWD/$dir"
cd "$(dirname "$0")/.."
mkdir -p "${TMPDIR:-${RUNNER_TEMP:-target}}"

version=v0.10.1
sha256=785d381985140ffa172246d82089adeb7f2eb9c774d961c48f77a4494023afb5

name="cargo-machete-$version-x86_64-unknown-linux-musl"
tmp=$(mktemp -d "${TMPDIR:-${RUNNER_TEMP:-target}}/cargo-machete.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/$name.tar.gz" \
  "https://github.com/bnjbvr/cargo-machete/releases/download/$version/$name.tar.gz"
echo "$sha256  $tmp/$name.tar.gz" | sha256sum -c --quiet -
tar -xzf "$tmp/$name.tar.gz" -C "$tmp" "$name/cargo-machete"
mkdir -p "$dir"
install -m 0755 "$tmp/$name/cargo-machete" "$dir/cargo-machete"
"$dir/cargo-machete" --version
