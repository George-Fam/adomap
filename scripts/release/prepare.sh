#!/usr/bin/env bash
# Release workflow, `prepare` job: works out the version and makes the bump commit.
# Does not push. Writes `version` and `sha` to $GITHUB_OUTPUT.
# Env: BUMP (patch|minor|major|exact), EXACT (X.Y.Z, with BUMP=exact), DRY_RUN (true|false).
set -euo pipefail
cd "$(dirname "$0")/../.."

finish() {
  echo "version=$1" >>"$GITHUB_OUTPUT"
  echo "sha=$(git rev-parse HEAD)" >>"$GITHUB_OUTPUT"
}

current=$(scripts/check-version.sh)
if [[ "${DRY_RUN:-false}" == "true" ]]; then
  finish "$current"
  exit 0
fi

if [[ "$BUMP" == "exact" ]]; then arg="${EXACT:-}"; else arg="$BUMP"; fi
# Checked before anything is edited. A malformed value is rejected by bump-version.sh.
if [[ "$BUMP" == "exact" && "$(printf '%s\n%s\n' "$current" "$arg" | sort -V | tail -n 1)" != "$arg" ]]; then
  echo "::error::$arg is lower than the current version $current."
  exit 1
fi
version=$(scripts/bump-version.sh "$arg" | tail -n 1)

# Exit 2 means "no such tag". Anything else but 0 is a failed lookup, not an answer.
rc=0
git ls-remote --exit-code --tags origin "refs/tags/v$version" >/dev/null || rc=$?
if [[ $rc -eq 0 ]]; then
  echo "::error::Tag v$version already exists."
  exit 1
elif [[ $rc -ne 2 ]]; then
  echo "::error::Could not check for tag v$version (git ls-remote exit $rc)."
  exit 1
fi

if git diff --quiet; then
  echo "Files already hold $version; no bump commit."
else
  # Only the version lines may differ: one line per file, two in each package-lock.json,
  # five in Cargo.lock (one per versioned workspace crate).
  files=(Cargo.lock package.json package-lock.json src-tauri/Cargo.toml
    crates/adomap-core/Cargo.toml crates/adomap-app/Cargo.toml crates/adomap-cli/Cargo.toml
    crates/adomap-wasm/Cargo.toml
    extension/package.json extension/package-lock.json extension/vss-extension.json
    mcp/package.json mcp/package-lock.json)
  expected=$(
    printf '1\t1\t%s\n' package.json src-tauri/Cargo.toml crates/adomap-core/Cargo.toml \
      crates/adomap-app/Cargo.toml crates/adomap-cli/Cargo.toml crates/adomap-wasm/Cargo.toml \
      extension/package.json extension/vss-extension.json mcp/package.json
    printf '2\t2\t%s\n' package-lock.json extension/package-lock.json mcp/package-lock.json
    printf '5\t5\tCargo.lock\n'
  )
  if [[ "$(git diff --numstat | LC_ALL=C sort)" != "$(LC_ALL=C sort <<<"$expected")" ]]; then
    echo "::error::The bump changed more than the version lines."
    git diff --stat
    exit 1
  fi
  git -c user.name="github-actions[bot]" \
    -c user.email="41898282+github-actions[bot]@users.noreply.github.com" \
    commit --quiet -m "chore(release): v$version" -- "${files[@]}"
fi
finish "$version"
