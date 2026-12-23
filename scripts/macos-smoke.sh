#!/usr/bin/env bash
# Used by .github/workflows/macos-smoke.yml, one subcommand per workflow step.
# Checks the packaged app on a GitHub Mac runner against the mock server with the synthetic scenario.
# Must work with the Bash 3.2 shipped on macOS.
#
# A green run means:
# - The .dmg installs and its code signature is valid.
# - The app started, asked the mock server for the work items, and wrote them to its cache (the same items adomap-cli read).
# - The app stayed alive and its page came up at each of the nine starts, one per view, with no crash report.
# - adomap-cli and adomap-mcp answered with the project's data.
#
# A green run does not mean:
# - The views look right or drew anything. The screenshots are for a person to look at and never decide the result.
# - Clicking, Gatekeeper on a user's Mac, or a token shared between the app and adomap-cli without a password dialog work (none are tested).
set -euo pipefail
export LC_ALL=C
root=$(cd "$(dirname "$0")/.." && pwd)

usage="usage: scripts/macos-smoke.sh install DMG | server MOCK | cli | app | mcp TGZ | collect"
if [[ "${RUNNER_ENVIRONMENT:-}" != "github-hosted" ]]; then
  echo "macos-smoke: only for a throwaway GitHub-hosted runner: it replaces the default keychain and the app's data." >&2
  exit 2
fi

identifier=io.github.adomap
project=Atlas
views="rollup roadmap waves map table blockers attention sprint"
app="${APP_DIR:-/Applications}/adomap.app"
cli="$app/Contents/MacOS/adomap-cli"
data="$HOME/Library/Application Support/$identifier"
reports="$HOME/Library/Logs/DiagnosticReports"
work="$RUNNER_TEMP/smoke-private"
out="$RUNNER_TEMP/smoke-artifacts"
mkdir -p "$work" "$out/shots"

step="${1:-none}"
problems="$work/problems-$step"

# macOS commands can wait forever on a dialog that nobody on a runner can answer. In the first
# run, 'open' used up its step's time limit because it does not return while the Gatekeeper dialog
# is up. Every command that could raise a dialog runs under a short limit. macOS has no 'timeout'
# command, so perl's alarm stops it with exit code 142.
within() {
  local seconds="$1" rc=0
  shift
  perl -e 'alarm shift; exec @ARGV or exit 127' "$seconds" "$@" || rc=$?
  [[ "$rc" -ne 142 ]] || echo "$(basename "$1") was stopped after $seconds seconds without an answer." >&2
  return "$rc"
}

picture() {
  within 30 screencapture -x "$@" || note "no picture: ${*: -1}"
}

# Records a failure with a screenshot of the screen and lets the step go on where it can; the
# step exits non-zero at the end. Use 'fail' instead when nothing useful can follow.
problem() {
  echo "::error::$1" >&2
  note "problem in $step: $1" >&2
  echo "$1" >>"$problems"
  picture "$out/shots/problem-$step-$(wc -l <"$problems" | tr -d ' ').png"
}

fail() {
  problem "$1"
  exit 1
}

note() {
  echo "$1" | tee -a "$out/facts.txt"
}

facts() {
  note "\$ $*"
  { "$@" 2>&1 || echo "exit $?"; } | tee -a "$out/facts.txt"
}

app_pid() {
  pgrep -x adomap | head -n 1 || true
}

# Uses a signal instead of AppleScript 'quit': the runner images allow osascript to control System Events, not adomap itself.
stop_app() {
  local pid
  pid=$(app_pid)
  [[ -n "$pid" ]] || return 0
  kill "$pid"
  for _ in $(seq 10); do
    [[ -n "$(app_pid)" ]] || { sleep 2; return 0; }
    sleep 1
  done
  note "the app did not stop on a signal, killed"
  kill -9 "$pid" || true
  sleep 2
}

crash_reports() {
  find "$reports" -type f \( -iname 'adomap*' -o -iname 'com.apple.WebKit*' \) 2>/dev/null || true
}

quarantine() {
  xattr -r -w com.apple.quarantine "0083;$(printf '%x' "$(date +%s)");Safari;$(uuidgen)" "$1"
}

quarantined_files() {
  xattr -lr "$app" 2>/dev/null | grep -c com.apple.quarantine || true
}

install_app() {
  local dmg="$work/adomap.dmg" mnt="$work/mnt" pid flagged opener
  facts sw_vers
  facts uname -m
  facts spctl --status
  cp "$1" "$dmg"
  quarantine "$dmg"
  mkdir -p "$mnt"
  within 60 hdiutil attach -readonly -nobrowse -mountpoint "$mnt" "$dmg" >/dev/null || fail "The .dmg does not mount."
  within 60 ditto "$mnt/adomap.app" "$app" || fail "The app cannot be copied from the .dmg."
  hdiutil detach "$mnt" >/dev/null || note "the .dmg stays mounted"
  if xattr -p com.apple.quarantine "$app" >/dev/null 2>&1; then
    note "quarantine: carried over from the .dmg by the copy"
  else
    note "quarantine: not carried over by the copy, set by this script"
    quarantine "$app"
  fi
  flagged=$(quarantined_files)
  note "files with the quarantine flag: $flagged"
  [[ "$flagged" -gt 0 ]] || problem "The quarantine flag could not be set or read."
  facts lipo -archs "$app/Contents/MacOS/adomap"
  facts lipo -archs "$cli"
  codesign --verify --deep --strict --verbose=2 "$app" 2>&1 | tee -a "$out/facts.txt" ||
    problem "The code signature of the app is not valid."
  facts codesign -d --verbose=2 "$app"
  facts spctl --assess --type execute --verbose=2 "$app"

  # Records what a user sees when opening the app before following docs/setup.md. Both runner
  # images have Gatekeeper on, so 'open' runs in the background because it does not return while
  # the Gatekeeper dialog is up. Kept as a record, not a check.
  within 30 open "$app" &
  opener=$!
  sleep 12
  picture "$out/shots/00-first-open-quarantined.png"
  pid=$(app_pid)
  note "app process after opening it with the quarantine flag: ${pid:-none}"
  # 'open' ends only when the Gatekeeper dialog is answered. Ending CoreServicesUIAgent while 'open'
  # waits brings the dialog back, and it then covers the later pictures. Pressing Done works because
  # the runner images allow osascript to control System Events (unlike adomap itself in stop_app).
  within 15 osascript -e 'tell application "System Events" to tell process "CoreServicesUIAgent" to click button "Done" of window 1' ||
    note "the Gatekeeper dialog could not be answered with Done"
  wait "$opener" || note "open with the quarantine flag: exit $?"
  [[ -z "$(app_pid)" ]] || kill -9 "$(app_pid)" || true
  killall CoreServicesUIAgent 2>/dev/null || true

  # The command given in docs/setup.md.
  xattr -dr com.apple.quarantine "$app"
  flagged=$(quarantined_files)
  [[ "$flagged" -eq 0 ]] || fail "$flagged files still have the quarantine flag after the command from docs/setup.md."
}

start_server() {
  local log="$out/mock.log" port url id
  openssl rand -hex 24 >"$work/token"
  nohup "$1" --tls --pat "$(cat "$work/token")" --print-requests >"$log" 2>&1 &
  echo $! >"$work/mock.pid"
  for _ in $(seq 30); do
    grep -q 'END CERTIFICATE' "$log" && break
    sleep 1
  done
  sed -n '/BEGIN CERTIFICATE/,/END CERTIFICATE/p' "$log" >"$work/ca.pem"
  port=$(sed -n 's|^listening on https://[^:/]*:\([0-9]*\).*|\1|p' "$log")
  [[ -n "$port" && -s "$work/ca.pem" ]] || fail "The mock server did not start with TLS."
  # localhost, not the IP address the mock prints: Apple's rules ask for a DNS name in the certificate.
  url="https://localhost:$port"
  id=$(printf 'user = ":%s"\n' "$(cat "$work/token")" |
    curl -sSf --max-time 20 -K - --cacert "$work/ca.pem" "$url/DefaultCollection/_apis/projects/$project?api-version=7.1" |
    jq -r '.id | ascii_downcase') || fail "The mock server does not answer for $project."
  echo "$url" >"$work/url"
  echo "$id" >"$work/project-id"

  mkdir -p "$data/profiles"
  jq '.id = "smoke" | .blocked_states = ["Blocked"]
    | (.types[] | select(.name == "Feature" or .name == "User Story") | .states) += [
        { name: "Ready for Work", category: "proposed", color: "b2b2b2" },
        { name: "Blocked", category: "in_progress", color: "cc293d" },
        { name: "Completed", category: "completed", color: "339933" }
      ]' "$root/crates/adomap-core/presets/agile.json" >"$data/profiles/smoke.json"
  jq -n --arg url "$url" --arg ca "$work/ca.pem" --arg id "$id" --arg name "$project" '{
    format: 2,
    connection: { server_url: $url, collection: "DefaultCollection", ca_cert_path: $ca },
    projects: [{ id: $id, name: $name, profile_id: "smoke" }],
    active_project: $id,
    diagnose: true
  }' >"$data/settings.json"
}

check_export() {
  local n
  n=$(jq '.snapshot.items | length' "$1") || n=0
  note "$2: $n work items, refreshed: $(jq .refreshed "$1")"
  [[ "$n" -gt 0 ]] || problem "$2 holds no work items."
}

cdhash() {
  local hash
  hash=$(codesign -d --verbose=3 "$1" 2>&1 | sed -n 's/^CDHash=//p')
  [[ "$hash" =~ ^[0-9a-f]{40}$ ]] || fail "No code hash for $1."
  echo "cdhash:$hash"
}

check_cli() {
  local keychain="$work/smoke.keychain-db" password account
  password=$(openssl rand -hex 24)
  # adomap uses the user's default keychain, so a temporary one takes its place.
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  security list-keychains -d user -s "$keychain"
  security default-keychain -d user -s "$keychain"

  facts "$cli" --version
  within 40 "$cli" login <"$work/token" || problem "adomap-cli login failed."
  within 40 "$cli" export --format json --refresh >"$out/export-refresh.json" || problem "adomap-cli export --refresh failed."
  check_export "$out/export-refresh.json" "adomap-cli export --refresh"
  within 40 "$cli" logout || problem "adomap-cli logout failed."

  # macOS ties a keychain item to the program that created it. Both binaries are ad hoc signed,
  # so each counts as another program. When the app reads a token saved by adomap-cli, macOS shows
  # a password dialog and the app window stays white until it is answered (seen on both macOS 26
  # arm64 and macOS 15 Intel in run 51232927800). This test avoids that dialog by recreating the
  # item and allowing both programs by code hash; it does not test sharing a token without it.
  # Changes the test keychain only, not adomap.
  account="$(cat "$work/url")/DefaultCollection"
  within 40 security add-generic-password -A -s "$identifier" -a "$account" -w "$(cat "$work/token")" "$keychain" ||
    fail "The token could not be added to the test keychain."
  # Apple's securityd gives ad hoc signed programs a 'cdhash:' prefix (partitionIdForProcess in
  # securityd/src/clientid.cpp) and compares the whole text.
  within 40 security set-generic-password-partition-list -S "$(cdhash "$app"),$(cdhash "$cli")" \
    -s "$identifier" -a "$account" -k "$password" "$keychain" >/dev/null ||
    fail "The programs allowed to read the token could not be set."
  # Tries the code hash rule with adomap-cli first, because the app depends on the same rule.
  within 40 "$cli" export --format json --refresh >"$work/export-by-hash.json" ||
    problem "adomap-cli cannot read the token allowed by code hash."
  check_export "$work/export-by-hash.json" "adomap-cli export with the token allowed by code hash"
}

# screencapture needs a window number, and no macOS command lists them.
build_window_tool() {
  cat >"$work/window.swift" <<'SWIFT'
import CoreGraphics
import Foundation

let pid = Int(CommandLine.arguments[1])
let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
for w in windows {
  guard (w[kCGWindowOwnerPID as String] as? NSNumber)?.intValue == pid,
    (w[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
    let number = w[kCGWindowNumber as String] as? NSNumber,
    let bounds = w[kCGWindowBounds as String] as? [String: Any],
    let width = bounds["Width"] as? NSNumber, let height = bounds["Height"] as? NSNumber
  else { continue }
  print(number.intValue, width.intValue, height.intValue)
}
SWIFT
  within 180 swiftc -o "$work/window" "$work/window.swift" || fail "The window tool does not compile."
}

requests() {
  grep -c "^request: .*$1" "$out/mock.log" || true
}

open_app() {
  local pid=""
  window=""
  asked=$(requests '/teams?')
  within 40 open "$app" || fail "The app does not open."
  for _ in $(seq 40); do
    pid=$(app_pid)
    if [[ -n "$pid" ]]; then
      window=$("$work/window" "$pid" | head -n 1) || true
      [[ -z "$window" ]] || return 0
    fi
    sleep 1
  done
  fail "The app shows no window (process: ${pid:-none})."
}

shoot() {
  sleep 6
  picture -o -l "${window%% *}" "$out/shots/$1.png"
  [[ -n "$(app_pid)" ]] || fail "The app stopped by itself in $1."
  # The page asks for the teams at each start, after its first drawing pass, so this shows the page came up; the app alone does not send it.
  [[ "$(requests '/teams?')" -gt "$asked" ]] || fail "The page did not ask the server for the teams in $1."
}

# There is no WebDriver for the macOS web view. The app opens a project in its last view,
# kept in local storage (WebKit's SQLite file, UTF-16 values), so change it there while the app is stopped.
set_view() {
  local json hex db changed=0
  json=$(jq -cn --arg id "$(cat "$work/project-id")" --arg view "$1" '{ projects: { ($id): { view: $view } } }')
  hex=$(printf '%s' "$json" | iconv -f UTF-8 -t UTF-16LE | xxd -p | tr -d '\n')
  while IFS= read -r db; do
    changed=$((changed + $(sqlite3 -cmd '.timeout 5000' "$db" \
      "UPDATE ItemTable SET value = X'$hex' WHERE key = 'adomap.projects'; SELECT changes();" || echo 0)))
  done < <(find "$HOME/Library/WebKit/$identifier/" -type f \( -name localstorage.sqlite3 -o -name '*.localstorage' \))
  [[ "$changed" -gt 0 ]] || fail "The page's local storage with the saved view was not found."
}

check_app() {
  local cache view n=1 before failed=0
  cache="$data/cache/$(cat "$work/project-id").json"
  build_window_tool
  [[ ! -e "$cache" ]] || fail "There is a cache before the app ran."
  before=$(requests workitemsbatch)
  open_app
  note "window (id, width, height): $window"
  # The app writes this file only after the page asked for a refresh, proving the page ran and the project loaded.
  for _ in $(seq 60); do
    [[ ! -s "$cache" ]] || break
    sleep 1
  done
  [[ -s "$cache" ]] || fail "The app did not load the project within 60 seconds."
  [[ "$(requests workitemsbatch)" -gt "$before" ]] || problem "The app did not ask the server for work items."
  (shoot 01-overview) || failed=1
  picture "$out/shots/01-overview-whole-screen.png"
  for view in $views; do
    n=$((n + 1))
    (
      stop_app
      set_view "$view"
      open_app
      shoot "$(printf '%02d' "$n")-$view"
    ) || failed=$((failed + 1))
    # Stop after two failed views: the rest would likely fail for the same reason and use up the step's time.
    [[ "$failed" -lt 2 ]] || break
  done
  stop_app

  within 40 "$cli" export --format json >"$out/export-app-cache.json" || problem "adomap-cli cannot read the app's cache."
  check_export "$out/export-app-cache.json" "the cache the app wrote"

  jq -en --slurpfile a "$out/export-refresh.json" --slurpfile b "$out/export-app-cache.json" \
    '[$a, $b | .[0].snapshot.items | map(.id) | sort] | .[0] == .[1]' >/dev/null ||
    problem "The app's cache does not hold the work items adomap-cli read from the server."

  sleep 5
  [[ -z "$(crash_reports)" ]] || problem "There are crash reports: $(crash_reports)"
}

check_mcp() {
  local tgz reply="$out/mcp.jsonl" doc="$out/export-app-cache.json" refresh=false
  # Asks the server when the app wrote no cache, so this step still gives a result after a failed app step.
  if [[ ! -s "$doc" ]]; then
    note "adomap-mcp: there is no app cache, asked to read from the server instead"
    doc="$out/export-refresh.json" refresh=true
  fi
  # Use a full path because npm takes a relative path such as packages/x.tgz for a GitHub repository.
  tgz="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
  within 120 npm install --prefix "$work/mcp" --ignore-scripts --no-audit --no-fund "$tgz" || fail "adomap-mcp does not install."
  # shellcheck disable=SC2094
  {
    echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"smoke","version":"1"}}}'
    echo '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    echo '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"get_project_summary","arguments":{"refresh":'"$refresh"'}}}'
    # Keeps stdin open until the answer is there.
    for _ in $(seq 60); do
      grep -q '"id":2' "$reply" 2>/dev/null && break
      sleep 1
    done
  } | within 90 "$work/mcp/node_modules/.bin/adomap-mcp" >"$reply" || problem "adomap-mcp did not end by itself."
  jq -es --arg project "$project" --slurpfile app "$doc" --argjson refresh "$refresh" '
    map(select(.id == 2)) | length == 1 and (.[0].result | .isError != true and
      (.content[0].text | fromjson | .project.name == $project and .refreshed == $refresh
        and .items == ($app[0].snapshot.items | length) and .cards.count > 0))' \
    "$reply" >/dev/null || fail "adomap-mcp did not summarize the project."
  note "adomap-mcp: get_project_summary matches $(basename "$doc")"
}

collect() {
  local token encoded file
  picture "$out/shots/99-end.png"
  mkdir -p "$out/crash-reports" "$out/traces"
  while IFS= read -r file; do
    [[ -z "$file" ]] || cp "$file" "$out/crash-reports/"
  done <<<"$(crash_reports)"
  cp "$data"/traces/* "$out/traces/" 2>/dev/null || true
  # securityd logs a refused keychain read with both code hashes.
  within 120 log show --last 30m --style compact \
    --predicate 'process == "adomap" OR process BEGINSWITH "com.apple.WebKit"
      OR (process == "securityd" AND eventMessage CONTAINS "partition")' >"$out/system-log.txt" 2>&1 || true
  [[ ! -s "$work/mock.pid" ]] || kill "$(cat "$work/mock.pid")" 2>/dev/null || true
  [[ -s "$work/token" ]] || return 0
  # Last check before the upload.
  token=$(cat "$work/token")
  encoded=$(printf ':%s' "$token" | base64 | tr -d '\n')
  if grep -rqF -e "$token" -e "$encoded" "$out"; then
    rm -rf "$out"
    fail "The synthetic token was in the files to upload. Nothing is uploaded."
  fi
}

case "${1:-}" in
  install) install_app "${2:?$usage}" ;;
  server) start_server "${2:?$usage}" ;;
  cli) check_cli ;;
  app) check_app ;;
  mcp) check_mcp "${2:?$usage}" ;;
  collect) collect ;;
  *)
    echo "$usage" >&2
    exit 2
    ;;
esac

[[ ! -s "$problems" ]] || exit 1
