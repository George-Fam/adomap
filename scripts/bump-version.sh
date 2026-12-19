#!/usr/bin/env bash
# Sets the app version in every file that carries it.
# Usage: scripts/bump-version.sh patch|minor|major|X.Y.Z
# Edits package.json, package-lock.json, src-tauri/Cargo.toml, crates/*/Cargo.toml, Cargo.lock,
# extension/package.json, extension/package-lock.json, extension/vss-extension.json,
# mcp/package.json and mcp/package-lock.json.
# Does not commit or tag. Prints the new version as the last line.
set -euo pipefail
export LC_ALL=C
cd "$(dirname "$0")/.."

arg="${1:-}"
current=$(scripts/check-version.sh)
IFS=. read -r major minor patch <<<"$current"

case "$arg" in
  patch) new="$major.$minor.$((patch + 1))" ;;
  minor) new="$major.$((minor + 1)).0" ;;
  major) new="$((major + 1)).0.0" ;;
  *)
    if [[ ! "$arg" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
      echo "usage: scripts/bump-version.sh patch|minor|major|X.Y.Z" >&2
      exit 2
    fi
    new="$arg"
    ;;
esac

# On any failure, put the files back as they were.
cargo_tomls=(src-tauri/Cargo.toml crates/adomap-core/Cargo.toml crates/adomap-app/Cargo.toml
  crates/adomap-cli/Cargo.toml crates/adomap-wasm/Cargo.toml)
files=(package.json package-lock.json "${cargo_tomls[@]}" Cargo.lock
  extension/package.json extension/package-lock.json extension/vss-extension.json
  mcp/package.json mcp/package-lock.json)
backup=$(mktemp -d)
cp --parents "${files[@]}" "$backup"
restore() {
  local rc=$?
  if [[ $rc -ne 0 ]]; then cp -r "$backup/." .; fi
  rm -rf "$backup"
  exit $rc
}
trap restore EXIT

npm version "$new" --no-git-tag-version --allow-same-version --ignore-scripts >/dev/null

(cd extension && npm version "$new" --no-git-tag-version --allow-same-version --ignore-scripts >/dev/null)

(cd mcp && npm version "$new" --no-git-tag-version --allow-same-version --ignore-scripts >/dev/null)

# The manifest keeps its formatting: only its first "version" line changes.
sed -i -E '0,/^  "version": "[^"]*"/s//  "version": "'"$new"'"/' extension/vss-extension.json

for f in "${cargo_tomls[@]}"; do
  tmp=$(mktemp)
  awk -v v="$new" '
    /^\[package\]/ { p = 1 }
    /^\[/ && !/^\[package\]/ { p = 0 }
    p && !done && /^version *=/ { print "version = \"" v "\""; done = 1; next }
    { print }
  ' "$f" >"$tmp"
  cat "$tmp" >"$f"
  rm -f "$tmp"
done

# Rewrites only the workspace members' entries in Cargo.lock.
cargo update --workspace --offline --quiet 2>/dev/null || cargo update --workspace --quiet

scripts/check-version.sh "$new"
