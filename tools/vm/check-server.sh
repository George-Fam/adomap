#!/usr/bin/env bash
# Checks the server behaviour the mock assumes and adomap has not verified yet (issue #15).
#
# Read-only: GET requests, plus POST to the WIQL and workitemsbatch endpoints only.
# The token is read from ADOMAP_PAT or asked for, passed to curl on stdin, and never printed.
# The output holds status codes, error type keys, link type names and counts, and the
# types and states of the system processes. No work item content. Read it before you share it:
# custom link type names and server error messages may still name your organisation.
#
# Usage: check-server.sh --url https://ado.example.com/DefaultCollection --project Atlas [--cacert ca.pem]
# Needs: bash, curl, jq.

set -euo pipefail
set +x

url="" project="" cacert=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --url) url="${2%/}"; shift 2 ;;
    --project) project="$2"; shift 2 ;;
    --cacert) cacert="$2"; shift 2 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$url" && -n "$project" ]] || { echo "Need --url and --project. See --help." >&2; exit 2; }
for tool in curl jq; do command -v "$tool" >/dev/null || { echo "Needs $tool." >&2; exit 2; }; done

pat="${ADOMAP_PAT:-}"
if [[ -z "$pat" ]]; then
  read -rsp "Personal access token (not shown): " pat </dev/tty; echo >&2
fi
[[ -n "$pat" ]] || { echo "No token." >&2; exit 2; }

api="7.1"
proj_enc="$(jq -rn --arg p "$project" '$p|@uri')"
presets_dir="$(cd "$(dirname "$0")/../../src-tauri/presets" && pwd)"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# req TOKEN METHOD URL [BODY_FILE]: writes the body to $work/body and the headers to
# $work/head, prints the status code. TOKEN "-" sends no credentials.
req() {
  local token="$1" method="$2" target="$3" body="${4:-}"
  local args=(-sS -o "$work/body" -D "$work/head" -w '%{http_code}' -X "$method" --max-time 60)
  [[ -n "$cacert" ]] && args+=(--cacert "$cacert")
  [[ -n "$body" ]] && args+=(-H 'Content-Type: application/json' --data-binary "@$body")
  if [[ "$token" == "-" ]]; then
    curl "${args[@]}" -K /dev/null "$target" || echo "000"
  else
    printf 'user = ":%s"\n' "$token" | curl "${args[@]}" -K - "$target" || echo "000"
  fi
}

# Error summary: the JSON typeKey and message, or the content type and size of a non-JSON body.
describe() {
  if jq -e . "$work/body" >/dev/null 2>&1; then
    jq -r '"  typeKey: \(.typeKey // "-")\n  message: \(.message // "-")"' "$work/body"
  else
    local ctype
    ctype="$(grep -i '^content-type:' "$work/head" | tail -1 | tr -d '\r' || true)"
    echo "  not JSON. ${ctype:-no content type}, $(wc -c <"$work/body") bytes"
  fi
}

# Header names and schemes only: quoted values (such as a realm with the host name) are hidden.
auth_headers() {
  grep -i '^www-authenticate:' "$work/head" | tr -d '\r' | sed -E 's/"[^"]*"/"..."/g; s/^/  /' || echo "  no WWW-Authenticate header"
}

echo "== 1. Unsupported api-version (99.0)"
code="$(req "$pat" GET "$url/_apis/projects?api-version=99.0")"
echo "  HTTP $code"; describe

echo; echo "== 2a. Wrong PAT"
code="$(req "adomapcheck0000000000000000000000000000000000000000" GET "$url/_apis/projects?api-version=$api")"
echo "  HTTP $code"; describe; auth_headers
grep -i '^location:' "$work/head" >/dev/null && echo "  redirects (Location header present)"

echo; echo "== 2b. No credentials"
code="$(req - GET "$url/_apis/projects?api-version=$api")"
echo "  HTTP $code"; describe; auth_headers

echo; echo "== 3a. Link types on the server (usage workItemLink)"
code="$(req "$pat" GET "$url/_apis/wit/workitemrelationtypes?api-version=$api")"
if [[ "$code" == 200 ]]; then
  jq -r '.value[] | select(.attributes.usage == "workItemLink")
    | "  \(.referenceName)  topology=\(.attributes.topology // "-")  enabled=\(.attributes.enabled // "-")"' "$work/body" | sort
else echo "  HTTP $code"; describe; fi

echo; echo "== 3b. Link ends in the project's data (WIQL WorkItemLinks, rel name: count)"
jq -n '{query: "SELECT [System.Id] FROM WorkItemLinks WHERE [Source].[System.TeamProject] = @project AND [Target].[System.TeamProject] = @project MODE (MustContain)"}' >"$work/wiql.json"
code="$(req "$pat" POST "$url/$proj_enc/_apis/wit/wiql?api-version=$api" "$work/wiql.json")"
if [[ "$code" == 200 ]]; then
  jq -r '[.workItemRelations[] | .rel // "(root, no rel)"] | group_by(.) | .[] | "  \(.[0]): \(length)"' "$work/body"
  # Items with a non-hierarchy link, for 3c.
  jq -c '[.workItemRelations[] | select(.rel != null and (.rel | test("Hierarchy") | not))
    | .source.id, .target.id] | unique | .[:200]' "$work/body" >"$work/ids.json"
else echo "  HTTP $code"; describe; echo '[]' >"$work/ids.json"; fi

echo; echo "== 3c. Link ends on the items themselves (workitemsbatch relations, rel name: count)"
if [[ "$(jq length "$work/ids.json")" -gt 0 ]]; then
  jq '{ids: ., "$expand": "Relations"}' "$work/ids.json" >"$work/batch.json"
  code="$(req "$pat" POST "$url/$proj_enc/_apis/wit/workitemsbatch?api-version=$api" "$work/batch.json")"
  if [[ "$code" == 200 ]]; then
    echo "  $(jq length "$work/ids.json") items with a non-hierarchy link"
    jq -r '[.value[].relations // [] | .[] | .rel] | group_by(.) | .[] | "  \(.[0]): \(length)"' "$work/body"
  else echo "  HTTP $code"; describe; fi
else
  echo "  no items with a non-hierarchy link in this project"
fi

echo; echo "== 4. System processes compared with the presets"
cat_map='{"Proposed":"proposed","InProgress":"in_progress","Resolved":"resolved","Completed":"completed","Removed":"removed"}'
code="$(req "$pat" GET "$url/_apis/work/processes?api-version=$api")"
if [[ "$code" != 200 ]]; then echo "  HTTP $code"; describe; exit 0; fi
cp "$work/body" "$work/processes.json"
for id in agile scrum cmmi basic; do
  preset="$presets_dir/$id.json"
  name="$(jq -r --arg id "$id" '.value[] | select(.customizationType == "system" and (.name | ascii_downcase) == $id) | .name' "$work/processes.json" | head -1)"
  type_id="$(jq -r --arg id "$id" '.value[] | select(.customizationType == "system" and (.name | ascii_downcase) == $id) | .typeId' "$work/processes.json" | head -1)"
  echo "-- $id"
  if [[ -z "$type_id" ]]; then echo "  no system process named like this on the server"; continue; fi
  code="$(req "$pat" GET "$url/_apis/work/processes/$type_id/workitemtypes?\$expand=states&api-version=$api")"
  if [[ "$code" != 200 ]]; then echo "  HTTP $code"; describe; continue; fi
  # Both sides as {type: ["State=category", ...]}, then the differences.
  jq --argjson m "$cat_map" '[.value[] | select(.isDisabled != true)
      | {key: .name, value: ([.states[] | select(.hidden != true) | "\(.name)=\($m[.stateCategory] // .stateCategory)"] | sort)}]
    | from_entries' "$work/body" >"$work/server.json"
  jq '[.types[] | {key: .name, value: ([.states[] | "\(.name)=\(.category)"] | sort)}] | from_entries' "$preset" >"$work/preset.json"
  jq -r --arg name "$name" --slurpfile p "$work/preset.json" '
    . as $s | $p[0] as $p
    | ([$s | keys[] | select(. as $k | $p | has($k) | not)] | map("  type on the server only: \(.)")) +
      ([$p | keys[] | select(. as $k | $s | has($k) | not)] | map("  type in the preset only: \(.)")) +
      ([$s | keys[] | select(. as $k | $p | has($k)) as $t
        | ($s[$t] - $p[$t] | map("  \($t): state on the server only: \(.)"))[],
          ($p[$t] - $s[$t] | map("  \($t): state in the preset only: \(.)"))[]])
    | if length == 0 then "  matches (\($name))" else .[] end' "$work/server.json"
done
