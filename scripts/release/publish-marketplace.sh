#!/usr/bin/env bash
# Release workflow, `publish-marketplace` job: uploads the released .vsix to the Visual Studio Marketplace
# with trusted publishing (a GitHub OIDC token exchanged for a Marketplace credential, no PAT).
# Updates an existing extension only: the first version is uploaded by hand (docs/release.md).
# Env: VSIX (path), EXPECTED_SHA256 (from sign-extension), VERSION (the release), MARKETPLACE_URL,
#   SIGNED and REQUIRE_SIGNING (true|false), ACTIONS_ID_TOKEN_REQUEST_URL and _TOKEN (set by the runner).
# Prints only HTTP status codes, an error type and the package identity. Never a token or a response body.
set -euo pipefail
tmp=$(mktemp -d "$RUNNER_TEMP/marketplace.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

if [[ "$SIGNED" != true ]]; then
  if [[ "$REQUIRE_SIGNING" == true ]]; then
    echo "::error::REQUIRE_SIGNING is set but AZURE_SIGNING_ACCOUNT is not."
    exit 1
  fi
  echo "::warning::AZURE_SIGNING_ACCOUNT is not set. The extension uploaded to the Marketplace is not signed."
fi

# The file that was signed, attested and released, nothing else.
actual=$(sha256sum "$VSIX" | cut -d ' ' -f 1)
if [[ ! "$EXPECTED_SHA256" =~ ^[0-9a-f]{64}$ || "$actual" != "$EXPECTED_SHA256" ]]; then
  echo "::error::The .vsix has SHA-256 $actual, expected '$EXPECTED_SHA256'. Not uploaded."
  exit 1
fi

# Publisher, id and version come from the verified package, not from this file.
identity=$(unzip -p "$VSIX" extension.vsixmanifest | tr '\r\n' '  ' | grep -o '<Identity [^>]*>' || true)
if [[ $(grep -c . <<<"$identity") -ne 1 ]]; then
  echo "::error::The .vsix manifest has no single Identity element. Not uploaded."
  exit 1
fi
attr() { sed -n "s/.* $1=\"\([^\"]*\)\".*/\1/p" <<<"$identity"; }
PUBLISHER=$(attr Publisher)
EXTENSION=$(attr Id)
manifest_version=$(attr Version)
name_re='^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'
if [[ ! "$PUBLISHER" =~ $name_re || ! "$EXTENSION" =~ $name_re ||
  ! "$manifest_version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "::error::The .vsix manifest has an unexpected publisher, id or version. Not uploaded."
  exit 1
fi
if [[ "$manifest_version" != "$VERSION" ]]; then
  echo "::error::The .vsix is version $manifest_version, the release is $VERSION. Not uploaded."
  exit 1
fi
echo "Package: $PUBLISHER.$EXTENSION $manifest_version"

# call OUT CURL-ARGS... < header-line: prints the HTTP status only, the body goes to OUT.
# The Authorization header comes on stdin, so no token is on a command line.
call() {
  local out=$1
  shift
  curl --proto '=https' --tlsv1.2 --fail-with-body --silent --show-error --max-time 120 \
    -H @- -o "$out" -w '%{http_code}' "$@" || true
}
# The error type of a failed call. Never its message or body.
why() {
  local type
  type=$(jq -r '.typeKey // empty' "$1" 2>/dev/null || true)
  if [[ "$type" =~ ^[A-Za-z0-9_.]{1,100}$ ]]; then echo "Error type: $type"; fi
}

# 1. A GitHub OIDC token for the Marketplace.
status=$(call "$tmp/id.json" "$ACTIONS_ID_TOKEN_REQUEST_URL&audience=marketplace.visualstudio.com" \
  <<<"Authorization: Bearer $ACTIONS_ID_TOKEN_REQUEST_TOKEN")
id_token=$(jq -r '.value // empty' "$tmp/id.json" 2>/dev/null || true)
if [[ -n "$id_token" ]]; then echo "::add-mask::$id_token"; fi
rm -f "$tmp/id.json"
echo "GitHub OIDC token: HTTP $status"
if [[ "$status" != 200 || -z "$id_token" ]]; then
  echo "::error::Could not get a GitHub OIDC token."
  exit 1
fi

# 2. Exchange it for a Marketplace credential (valid 15 minutes, one exchange per OIDC token).
status=$(call "$tmp/token.json" -X POST \
  -H 'Content-Type: application/json' -H 'Accept: application/json' \
  --data "$(jq -cn --arg p "$PUBLISHER" '{publisherName: $p}')" \
  "$MARKETPLACE_URL/_apis/gallery/token?api-version=7.2-preview.1" \
  <<<"Authorization: FederatedToken $id_token")
unset id_token
credential=$(jq -r '.credential // empty' "$tmp/token.json" 2>/dev/null || true)
if [[ -n "$credential" ]]; then echo "::add-mask::$credential"; fi
echo "Token exchange: HTTP $status"
if [[ "$status" != 200 || -z "$credential" ]]; then
  why "$tmp/token.json"
  echo "::error::The Marketplace did not issue a publish credential. Check the trusted publishing policy."
  exit 1
fi
rm -f "$tmp/token.json"
basic=$(printf 'OAuth:%s' "$credential" | base64 -w0)
echo "::add-mask::$basic"
unset credential

# 3. Upload the package as a new version of the existing extension.
status=$(call "$tmp/extension.json" -X PUT \
  -H 'Content-Type: application/octet-stream' -H 'Accept: application/json' \
  --data-binary "@$VSIX" \
  "$MARKETPLACE_URL/_apis/gallery/publishers/$PUBLISHER/extensions/$EXTENSION?api-version=7.2-preview.2" \
  <<<"Authorization: Basic $basic")
unset basic
echo "Upload: HTTP $status"
case "$status" in
  200 | 201) ;;
  404)
    why "$tmp/extension.json"
    echo "::error::$PUBLISHER.$EXTENSION is not on the Marketplace. Upload the first version by hand (docs/release.md)."
    exit 1
    ;;
  *)
    why "$tmp/extension.json"
    echo "::error::The Marketplace rejected the upload."
    exit 1
    ;;
esac
published=$(jq -r '.versions[0].version // empty' "$tmp/extension.json" 2>/dev/null || true)
if [[ ! "$published" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then published=unknown; fi
echo "Marketplace version: $published"
if [[ "$published" != "$VERSION" ]]; then
  echo "::warning::The Marketplace reports version $published, expected $VERSION."
fi
