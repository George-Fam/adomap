#!/usr/bin/env bash
# Installs the Linux build dependencies on a CI runner (Ubuntu).
# Usage: scripts/install-linux-deps.sh [extra-package...]
# Retries, because the Ubuntu mirrors are at times slow or in the middle of a sync.
set -euo pipefail

# libkrb5-dev, libclang-dev, clang, pkg-config: GSSAPI for Windows sign-in (libgssapi-sys runs bindgen).
packages=(libwebkit2gtk-4.1-dev libayatana-appindicator3-dev librsvg2-dev libsecret-1-dev libkrb5-dev libclang-dev clang pkg-config "$@")
apt=(sudo env DEBIAN_FRONTEND=noninteractive apt-get -o Acquire::Retries=3 -o Acquire::http::Timeout=30 -o Acquire::https::Timeout=30)

attempts=4
for ((attempt = 1; attempt <= attempts; attempt++)); do
  # The download is separate and time-limited, so a crawling mirror is cut off
  # without ever interrupting dpkg in the middle of an install.
  # A failed index update is not fatal: apt keeps the previous index (the runner image
  # ships one), and the install below only fails if a package it names is really gone.
  "${apt[@]}" update || echo "::warning::apt-get update failed; trying with the index already on the runner."
  if timeout 300 "${apt[@]}" install -y --download-only "${packages[@]}" &&
    "${apt[@]}" install -y "${packages[@]}"; then
    exit 0
  fi
  if ((attempt < attempts)); then
    wait=$((attempt * 60))
    echo "::warning::apt failed (attempt $attempt of $attempts). Retrying in ${wait}s."
    sleep "$wait"
  fi
done
echo "::error::apt failed $attempts times."
exit 1
