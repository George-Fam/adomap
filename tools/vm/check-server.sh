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
set +x # never trace: the token is in a variable

readonly API_VERSION="7.1"
readonly BAD_VERSION="99.0"
# Looks like a PAT to the server, but is not one.
readonly WRONG_PAT="adomapcheck0000000000000000000000000000000000000000"
# The system processes the presets in crates/adomap-core/presets/ describe, by file name.
readonly PRESET_IDS=(agile scrum cmmi basic)
# Most items to ask workitemsbatch about in check 3c.
readonly BATCH_LIMIT=200

# Set by parse_args and read_token.
url=""
project=""
cacert=""
pat=""

# ---------------------------------------------------------------------------
# Setup
# ---------------------------------------------------------------------------

fail() {
  echo "$1" >&2
  exit 2
}

usage() {
  sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --url)
        url="${2%/}"
        shift 2
        ;;
      --project)
        project="$2"
        shift 2
        ;;
      --cacert)
        cacert="$2"
        shift 2
        ;;
      -h | --help)
        usage
        exit 0
        ;;
      *)
        fail "Unknown argument: $1"
        ;;
    esac
  done

  if [[ -z "$url" || -z "$project" ]]; then
    fail "Need --url and --project. See --help."
  fi
}

require_tools() {
  local tool
  for tool in curl jq; do
    command -v "$tool" >/dev/null || fail "Needs $tool."
  done
}

read_token() {
  pat="${ADOMAP_PAT:-}"
  if [[ -z "$pat" ]]; then
    read -rsp "Personal access token (not shown): " pat </dev/tty
    echo >&2
  fi
  [[ -n "$pat" ]] || fail "No token."
}

# ---------------------------------------------------------------------------
# HTTP
# ---------------------------------------------------------------------------

# Every response is written to these two files; request prints the status code.
work=""
body_file=""
head_file=""

# request CREDENTIAL METHOD URL [JSON_FILE]
# CREDENTIAL is a token, or "none" to send no credentials. The token goes to curl as a
# config file on stdin, so it never appears in the process list.
request() {
  local credential="$1" method="$2" target="$3" json_file="${4:-}"
  local args=(--silent --show-error --max-time 60
    --request "$method"
    --output "$body_file" --dump-header "$head_file"
    --write-out '%{http_code}')

  if [[ -n "$cacert" ]]; then
    args+=(--cacert "$cacert")
  fi
  if [[ -n "$json_file" ]]; then
    args+=(--header 'Content-Type: application/json' --data-binary "@$json_file")
  fi

  if [[ "$credential" == "none" ]]; then
    curl "${args[@]}" --config /dev/null "$target" || echo "000"
  else
    printf 'user = ":%s"\n' "$credential" | curl "${args[@]}" --config - "$target" || echo "000"
  fi
}

# The JSON error's typeKey and message, or the content type and size of any other body.
print_error_body() {
  if jq -e . "$body_file" >/dev/null 2>&1; then
    jq -r '"  typeKey: \(.typeKey // "-")", "  message: \(.message // "-")"' "$body_file"
    return
  fi
  local content_type
  content_type="$(grep -i '^content-type:' "$head_file" | tail -1 | tr -d '\r' || true)"
  echo "  not JSON. ${content_type:-no content type}, $(wc -c <"$body_file") bytes"
}

print_failure() {
  echo "  HTTP $1"
  print_error_body
}

# The schemes the server offers. Quoted values, such as a realm naming the host, are hidden.
print_auth_challenges() {
  if ! grep -qi '^www-authenticate:' "$head_file"; then
    echo "  no WWW-Authenticate header"
    return
  fi
  grep -i '^www-authenticate:' "$head_file" \
    | tr -d '\r' \
    | sed -E 's/"[^"]*"/"..."/g; s/^/  /'
}

section() {
  echo
  echo "== $1"
}

# URL path segment for the project (spaces and other characters escaped).
project_path() {
  jq -rn --arg p "$project" '$p | @uri'
}

# ---------------------------------------------------------------------------
# Checks
# ---------------------------------------------------------------------------

# 1. The app probes api-version downward and relies on this error.
check_unsupported_api_version() {
  section "1. Unsupported api-version ($BAD_VERSION)"
  local code
  code="$(request "$pat" GET "$url/_apis/projects?api-version=$BAD_VERSION")"
  print_failure "$code"
}

# 2a and 2b. What a rejected sign-in looks like: status, body and offered schemes.
check_rejected_credentials() {
  local code

  section "2a. Wrong PAT"
  code="$(request "$WRONG_PAT" GET "$url/_apis/projects?api-version=$API_VERSION")"
  print_failure "$code"
  print_auth_challenges
  if grep -qi '^location:' "$head_file"; then
    echo "  redirects (Location header present)"
  fi

  section "2b. No credentials"
  code="$(request none GET "$url/_apis/projects?api-version=$API_VERSION")"
  print_failure "$code"
  print_auth_challenges
}

# 3a. Every work item link type, with its topology.
check_link_types() {
  section "3a. Link types on the server (usage workItemLink)"
  local code
  code="$(request "$pat" GET "$url/_apis/wit/workitemrelationtypes?api-version=$API_VERSION")"
  if [[ "$code" != 200 ]]; then
    print_failure "$code"
    return
  fi
  jq -r '
    .value[]
    | select(.attributes.usage == "workItemLink")
    | "  \(.referenceName)  topology=\(.attributes.topology // "-")  enabled=\(.attributes.enabled // "-")"
  ' "$body_file" | sort
}

# 3b. Which link ends a WorkItemLinks query returns. Also saves, for 3c, the IDs of
# items that have a link other than parent/child.
check_link_ends_in_query() {
  local ids_file="$1"
  section "3b. Link ends in the project's data (WIQL WorkItemLinks, rel name: count)"

  jq -n '{query: "SELECT [System.Id] FROM WorkItemLinks
                  WHERE [Source].[System.TeamProject] = @project
                    AND [Target].[System.TeamProject] = @project
                  MODE (MustContain)"}' >"$work/wiql.json"

  local code
  code="$(request "$pat" POST "$url/$(project_path)/_apis/wit/wiql?api-version=$API_VERSION" "$work/wiql.json")"
  if [[ "$code" != 200 ]]; then
    print_failure "$code"
    echo '[]' >"$ids_file"
    return
  fi

  jq -r '
    [.workItemRelations[] | .rel // "(root, no rel)"]
    | group_by(.)
    | .[]
    | "  \(.[0]): \(length)"
  ' "$body_file"

  jq -c --argjson limit "$BATCH_LIMIT" '
    [.workItemRelations[]
     | select(.rel != null and (.rel | test("Hierarchy") | not))
     | .source.id, .target.id]
    | unique
    | .[:$limit]
  ' "$body_file" >"$ids_file"
}

# 3c. Which link ends the items themselves carry (the app reads relations this way).
check_link_ends_on_items() {
  local ids_file="$1"
  section "3c. Link ends on the items themselves (workitemsbatch relations, rel name: count)"

  local count
  count="$(jq length "$ids_file")"
  if [[ "$count" -eq 0 ]]; then
    echo "  no items with a non-hierarchy link in this project"
    return
  fi

  jq '{ids: ., "$expand": "Relations"}' "$ids_file" >"$work/batch.json"

  local code
  code="$(request "$pat" POST "$url/$(project_path)/_apis/wit/workitemsbatch?api-version=$API_VERSION" "$work/batch.json")"
  if [[ "$code" != 200 ]]; then
    print_failure "$code"
    return
  fi

  echo "  $count items with a non-hierarchy link"
  jq -r '
    [.value[].relations // [] | .[] | .rel]
    | group_by(.)
    | .[]
    | "  \(.[0]): \(length)"
  ' "$body_file"
}

# Server states use categories like "InProgress"; presets use "in_progress".
readonly CATEGORY_NAMES='{
  "Proposed": "proposed",
  "InProgress": "in_progress",
  "Resolved": "resolved",
  "Completed": "completed",
  "Removed": "removed"
}'

# Both sides are reduced to {"Type": ["State=category", ...]} before comparing.
readonly SERVER_TYPES_FILTER='
  [.value[]
   | select(.isDisabled != true)
   | {key: .name,
      value: ([.states[]
               | select(.hidden != true)
               | "\(.name)=\($categories[.stateCategory] // .stateCategory)"]
              | sort)}]
  | from_entries'

readonly PRESET_TYPES_FILTER='
  [.types[]
   | {key: .name,
      value: ([.states[] | "\(.name)=\(.category)"] | sort)}]
  | from_entries'

# Input: the server side. $preset: the preset side. Prints each difference, or "matches".
readonly COMPARE_FILTER='
  . as $server
  | ($server | keys) as $server_types
  | ($preset | keys) as $preset_types
  | ($server_types - ($server_types - $preset_types)) as $shared_types
  | [ ($server_types - $preset_types)[] | "  type on the server only: \(.)" ]
  + [ ($preset_types - $server_types)[] | "  type in the preset only: \(.)" ]
  + [ $shared_types[] as $type
      | (($server[$type] - $preset[$type])[] | "  \($type): state on the server only: \(.)"),
        (($preset[$type] - $server[$type])[] | "  \($type): state in the preset only: \(.)") ]
  | if length == 0 then "  matches (\($name))" else .[] end'

# 4. The types and states of each system process, against the preset of the same name.
check_presets() {
  section "4. System processes compared with the presets"

  local presets_dir
  presets_dir="$(cd "$(dirname "$0")/../../crates/adomap-core/presets" && pwd)"

  local code
  code="$(request "$pat" GET "$url/_apis/work/processes?api-version=$API_VERSION")"
  if [[ "$code" != 200 ]]; then
    print_failure "$code"
    return
  fi
  cp "$body_file" "$work/processes.json"

  local id
  for id in "${PRESET_IDS[@]}"; do
    echo "-- $id"
    compare_process "$id" "$presets_dir/$id.json"
  done
}

compare_process() {
  local id="$1" preset_file="$2"

  local process
  process="$(jq -c --arg id "$id" '
    first(.value[] | select(.customizationType == "system" and (.name | ascii_downcase) == $id))
  ' "$work/processes.json")"
  if [[ -z "$process" ]]; then
    echo "  no system process named like this on the server"
    return
  fi

  local name type_id
  name="$(jq -r .name <<<"$process")"
  type_id="$(jq -r .typeId <<<"$process")"

  local code
  code="$(request "$pat" GET "$url/_apis/work/processes/$type_id/workitemtypes?\$expand=states&api-version=$API_VERSION")"
  if [[ "$code" != 200 ]]; then
    print_failure "$code"
    return
  fi

  jq --argjson categories "$CATEGORY_NAMES" "$SERVER_TYPES_FILTER" "$body_file" >"$work/server.json"
  jq "$PRESET_TYPES_FILTER" "$preset_file" >"$work/preset.json"
  jq -r --arg name "$name" --slurpfile preset_doc "$work/preset.json" \
    "\$preset_doc[0] as \$preset | $COMPARE_FILTER" "$work/server.json"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

main() {
  parse_args "$@"
  require_tools
  read_token

  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  body_file="$work/body"
  head_file="$work/head"

  check_unsupported_api_version
  check_rejected_credentials
  check_link_types
  check_link_ends_in_query "$work/ids.json"
  check_link_ends_on_items "$work/ids.json"
  check_presets
}

main "$@"
