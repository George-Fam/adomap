#!/usr/bin/env bash
# Temporary test, not for merge.
set -euo pipefail
export LC_ALL=C
root=$(cd "$(dirname "$0")/.." && pwd)

usage="usage: q1 | server | q3 | q2a | q2b | app | mcp | q4a | q4b | collect"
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
update=()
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

# The signer's name and team stay out of the public log and files.
hide() {
  if [[ -s "$work/hide.sed" ]]; then sed -f "$work/hide.sed"; else cat; fi
}

learn_signer() {
  codesign -d --verbose=2 "$1" 2>&1 |
    sed -n -e 's/^Authority=Developer ID Application: \(.*\) (.*/s|\1|NAME|g/p' -e 's/^TeamIdentifier=\([A-Z0-9]\{10\}\)$/s|\1|TEAM|g/p' >"$work/hide.sed"
}

note() {
  echo "$1" | hide | tee -a "$out/facts.txt"
}

facts() {
  note "\$ $*"
  { "$@" 2>&1 || echo "exit $?"; } | hide | tee -a "$out/facts.txt"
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

build_ui() {
  within 200 swiftc -o "$work/ui" "$root/scripts/macos-signed-ui.swift" || fail "The ui tool does not compile."
  facts "$work/ui" trusted
}

windows() {
  within 20 "$work/ui" windows >"$work/windows.txt" 2>&1 || true
  sed "s/^/[$1] /" "$work/windows.txt" | tee -a "$out/facts.txt"
}

look() {
  picture "$out/shots/$1.png"
  windows "$1"
}

pid_of() {
  if [[ "$1" == adomap ]]; then app_pid; else pgrep -f "/$1\$" | head -n 1 || true; fi
}

tree() {
  local pid
  pid=$(pid_of "$1")
  [[ -z "$pid" ]] || within 30 "$work/ui" tree "$pid" >"$out/tree-$2.txt" 2>&1 || true
}

press() {
  local pid=""
  for _ in 1 2 3 4 5 6; do
    pid=$(pid_of "$1")
    if [[ -n "$pid" ]] && within 20 "$work/ui" press "$pid" "$2" >"$work/press.txt" 2>&1; then
      note "pressed '$2' in $1"
      return 0
    fi
    sleep 1
  done
  note "not pressed '$2' in $1 (process ${pid:-none}): $(tail -n 1 "$work/press.txt" 2>/dev/null)"
  tree "$1" "$1-$(date +%H%M%S)"
  return 1
}

asked() {
  grep -qE "window: SecurityAgent" "$work/windows.txt"
}

yesno() {
  if "$@"; then echo yes; else echo no; fi
}

loaded() {
  [[ -s "$data/cache/$(cat "$work/project-id").json" ]]
}

put_cache_aside() {
  local n
  [[ -d "$data/cache" ]] || return 0
  n=$(find "$work" -maxdepth 1 -name 'old-cache-*' | wc -l | tr -d ' ')
  mv "$data/cache" "$work/old-cache-$n"
}

user_quarantine() {
  xattr -c "$1" 2>/dev/null || true
  xattr -w com.apple.quarantine "0083;$(printf '%x' "$(date +%s)");Safari;$(uuidgen)" "$1"
}

flags() {
  note "[$1] quarantine of the app: $(xattr -p com.apple.quarantine "$app" 2>/dev/null | cut -d';' -f1,3)"
  note "[$1] quarantine of adomap-cli: $(xattr -p com.apple.quarantine "$cli" 2>/dev/null | cut -d';' -f1,3)"
}

team() {
  codesign -d --verbose=2 "$app" 2>&1 | sed -n 's/^TeamIdentifier=//p'
}

drag_install() {
  local tag="$2" volume n
  cp "$1" "$work/$tag.dmg"
  user_quarantine "$work/$tag.dmg"
  within 60 open "$work/$tag.dmg" || note "[$tag] open of the .dmg: exit $?"
  sleep 6
  look "$tag-dmg"
  volume=$(find /Volumes -maxdepth 1 -name 'adomap*' | head -n 1)
  if [[ -z "$volume" ]]; then
    note "[$tag] the .dmg did not open, attached by command"
    within 60 hdiutil attach -readonly "$work/$tag.dmg" >/dev/null || fail "The .dmg does not mount."
    volume=$(find /Volumes -maxdepth 1 -name 'adomap*' | head -n 1)
  fi
  if within 90 osascript -e "tell application \"Finder\" to duplicate (POSIX file \"$volume/adomap.app\" as alias) to (POSIX file \"/Applications\" as alias) with replacing" >/dev/null; then
    note "[$tag] copied by Finder"
  else
    look "$tag-finder-problem"
    note "[$tag] not copied by Finder, copied by ditto"
    if [[ -d "$app" ]]; then
      n=$(find "$work" -maxdepth 1 -name 'old-app-*' | wc -l | tr -d ' ')
      mv "$app" "$work/old-app-$n"
    fi
    within 60 ditto "$volume/adomap.app" "$app" || fail "The app cannot be copied."
  fi
  sleep 2
  within 30 osascript -e 'tell application "Finder" to close every window' >/dev/null || true
  within 60 hdiutil detach "$volume" >/dev/null || note "[$tag] the .dmg stays mounted"
  flags "$tag"
  note "[$tag] signed by a team: $(yesno grep -qE '^[A-Z0-9]{10}$' <<<"$(team)")"
  codesign --verify --deep --strict "$app" 2>/dev/null || problem "[$tag] signature not valid"
  note "[$tag] spctl: $(spctl --assess --type execute --verbose=2 "$app" 2>&1 | head -n 2 | tr '\n' ' ')"
}

first_open() {
  local tag="$1" opener
  within 60 open "$app" &
  opener=$!
  sleep 3
  picture "$out/shots/$tag-3s.png"
  sleep 7
  look "$tag-10s"
  if grep -q "window: CoreServicesUIAgent" "$work/windows.txt"; then
    tree CoreServicesUIAgent "$tag"
    note "RESULT [$tag] macOS asked at the first open: yes"
    note "RESULT [$tag] it was the Not Opened window: $(yesno grep -q 'Not Opened' "$out/tree-$tag.txt")"
    press CoreServicesUIAgent Open || press CoreServicesUIAgent Done || true
    sleep 8
    look "$tag-answered"
  else
    note "RESULT [$tag] macOS asked at the first open: no"
  fi
  wait "$opener" || note "[$tag] open: exit $?"
  note "RESULT [$tag] the app runs after the first open: $(yesno test -n "$(app_pid)")"
  note "[$tag] runs from: $(ps -o comm= -p "$(app_pid)" 2>/dev/null)"
  flags "$tag after"
}

new_keychain() {
  password=$(openssl rand -hex 12)
  keychain="$work/$1.keychain-db"
  printf '%s\n' "$password" >"$work/keychain-password"
  security create-keychain -p "$password" "$keychain"
  security set-keychain-settings "$keychain"
  security unlock-keychain -p "$password" "$keychain"
  security list-keychains -d user -s "$keychain"
  security default-keychain -d user -s "$keychain"
}

close_questions() {
  sudo killall -9 SecurityAgent 2>/dev/null || true
  killall CoreServicesUIAgent 2>/dev/null || true
}

reset() {
  stop_app
  close_questions
  put_cache_aside
  new_keychain "$1"
}

watch_app() {
  local tag="$1"
  within 40 open "$app" || note "[$tag] open: exit $?"
  sleep 3
  picture "$out/shots/$tag-3s.png"
  sleep 9
  look "$tag-12s"
  note "RESULT [$tag] password question: $(yesno asked)"
  note "RESULT [$tag] project loaded without an answer: $(yesno loaded)"
}

answer_always() {
  local tag="$1" pid
  asked || return 0
  tree SecurityAgent "$tag"
  pid=$(pid_of SecurityAgent)
  within 20 "$work/ui" fill "${pid:-0}" <"$work/keychain-password" >"$work/fill.txt" 2>&1 || true
  note "[$tag] $(tr '\n' ' ' <"$work/fill.txt")"
  press SecurityAgent "Always Allow" || true
  sleep 10
  look "$tag-answered"
  note "RESULT [$tag] still asked after Always Allow: $(yesno asked)"
}

reopen() {
  stop_app
  close_questions
  put_cache_aside
  watch_app "$1"
}

cli_read() {
  local tag="$1" pid rc=0
  within 60 "$cli" export --format json --refresh >"$work/$tag.json" 2>"$work/$tag.err" &
  pid=$!
  sleep 10
  look "$tag"
  note "RESULT [$tag] password question: $(yesno asked)"
  answer_always "$tag"
  wait "$pid" || rc=$?
  note "RESULT [$tag] adomap-cli exit $rc, items: $(jq '.snapshot.items | length' "$work/$tag.json" 2>/dev/null) $(head -c 300 "$work/$tag.err")"
  close_questions
}

in_keychain() {
  security find-generic-password -s "$identifier" -a "$(cat "$work/url")/DefaultCollection" "$keychain" >/dev/null 2>&1
}

save_in_app() {
  local tag="$1"
  within 40 open "$app" || note "[$tag] open: exit $?"
  sleep 8
  look "$tag-no-token"
  if ! press adomap Settings; then
    problem "[$tag] Settings cannot be opened"
    return 0
  fi
  sleep 3
  for _ in 1 2 3; do
    within 40 "$work/ui" fill "$(app_pid)" <"$work/token" >"$work/fill.txt" 2>&1 && break
    sleep 2
  done
  note "[$tag] $(tr '\n' ' ' <"$work/fill.txt")"
  picture "$out/shots/$tag-typed.png"
  press adomap Save || true
  sleep 6
  look "$tag-saved"
  note "RESULT [$tag] the app saved the token: $(yesno in_keychain)"
  press adomap Refresh || true
  for _ in $(seq 20); do
    loaded && break
    sleep 1
  done
  note "RESULT [$tag] project loaded with it: $(yesno loaded)"
}

item_rule() {
  local rc=0
  within 30 security dump-keychain -a "$keychain" >"$work/dump-$1.txt" 2>&1 || rc=$?
  perl -pe 's/((?:[0-9a-fA-F]{2}){40,})/pack("H*",$1)/ge' "$work/dump-$1.txt" |
    sed "s/$(team)/TEAM/g" >"$out/rule-$1.txt"
  note "[$1] keychain rule: exit $rc, $(wc -l <"$out/rule-$1.txt" | tr -d ' ') lines"
}

in_terminal() {
  local tag="$1" f="$work/$1.command"
  printf '#!/bin/bash\n"%s" --version >"%s" 2>&1\necho "exit $?" >>"%s"\n"%s" --version\nsleep 25\n' \
    "$cli" "$work/$tag.txt" "$work/$tag.txt" "$cli" >"$f"
  chmod +x "$f"
  flags "$tag"
  within 40 open -a Terminal "$f" || note "[$tag] Terminal: exit $?"
  sleep 14
  look "$tag"
  note "RESULT [$tag] adomap-cli in Terminal: $(tr '\n' ' ' <"$work/$tag.txt" 2>/dev/null)"
  note "RESULT [$tag] warning window: $(yesno asked)"
  if asked; then
    tree CoreServicesUIAgent "$tag"
    press CoreServicesUIAgent Done || true
  fi
  killall Terminal 2>/dev/null || true
}

q1_open() {
  facts sw_vers
  facts uname -m
  facts spctl --status
  facts shasum -a 256 "$1"
  build_ui
  drag_install "$1" q1
  first_open q1-first-open
  stop_app
  within 40 open "$app" || true
  sleep 6
  look q1-second-open
  note "RESULT [q1-second-open] macOS asked again: $(yesno asked)"
  stop_app
}

q2_cli_then_app() {
  reset q2a
  within 40 "$cli" login <"$work/token" || problem "adomap-cli login failed."
  within 40 "$cli" export --format json --refresh >"$out/export-refresh.json" || problem "adomap-cli export --refresh failed."
  check_export "$out/export-refresh.json" "adomap-cli export --refresh"
  item_rule q2a-cli-saved
  watch_app q2a-app-reads
  answer_always q2a-app-reads
  note "RESULT [q2a-app-reads] project loaded at the end: $(yesno loaded)"
  item_rule q2a-after-always-allow
  reopen q2a-app-reads-again
  stop_app
  close_questions
}

q2_app_then_cli() {
  reset q2b
  save_in_app q2b-app-saves
  item_rule q2b-app-saved
  reopen q2b-app-reads-own
  cli_read q2b-cli-reads
  item_rule q2b-after-always-allow
  cli_read q2b-cli-reads-again
  stop_app
  close_questions
  put_cache_aside
}

install_old() {
  stop_app
  drag_install "$1" "$2"
  xattr -dr com.apple.quarantine "$app"
  facts "$cli" --version
}

q4_upgrade_app() {
  reset q4a
  install_old "$1" q4a-old
  save_in_app q4a-old-app-saves
  item_rule q4a-old-app-saved
  reopen q4a-old-app-reads-own
  stop_app
  close_questions
  drag_install "$2" q4a-new
  facts "$cli" --version
  put_cache_aside
  first_open q4a-new-first-open
  sleep 5
  look q4a-new-app-reads
  note "RESULT [q4a-new-app-reads] password question: $(yesno asked)"
  note "RESULT [q4a-new-app-reads] project loaded without an answer: $(yesno loaded)"
  answer_always q4a-new-app-reads
  note "RESULT [q4a-new-app-reads] project loaded at the end: $(yesno loaded)"
  reopen q4a-new-app-reads-again
  stop_app
  close_questions
}

q4_upgrade_cli() {
  reset q4b
  install_old "$1" q4b-old
  within 40 "$cli" login <"$work/token" || problem "0.8.0 adomap-cli login failed."
  item_rule q4b-old-cli-saved
  drag_install "$2" q4b-new
  in_terminal q4b-terminal-before-app
  cli_read q4b-new-cli-reads
  first_open q4b-new-first-open
  sleep 5
  look q4b-new-app-reads
  note "RESULT [q4b-new-app-reads] password question: $(yesno asked)"
  note "RESULT [q4b-new-app-reads] project loaded without an answer: $(yesno loaded)"
  press SecurityAgent Deny || true
  sleep 6
  look q4b-new-app-denied
  note "RESULT [q4b-new-app-denied] asked again after Deny: $(yesno asked)"
  stop_app
  close_questions
}

start_server() {
  local log="$out/mock.log" port url id
  openssl rand -hex 24 >"$work/token"
  openssl rand -hex 24 >"$work/token2"
  cat "$work/token" "$work/token2" >"$work/pats"
  export MOCK_PAT_FILE="$work/pats"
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
  all=$(requests "") before=$(requests workitemsbatch)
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
      OR (process == "securityd" AND eventMessage CONTAINS "keychain prompt")' >"$out/system-log.txt" 2>&1 || true
  [[ ! -s "$work/mock.pid" ]] || kill "$(cat "$work/mock.pid")" 2>/dev/null || true
  [[ -s "$work/token" ]] || return 0
  # Last check before the upload.
  token=$(cat "$work/token")
  encoded=$(printf ':%s' "$token" | base64 | tr -d '\n')
  if grep -rqF -e "$token" -e "$encoded" -e "$(cat "$work/token2")" -e "$(printf ':%s' "$(cat "$work/token2")" | base64 | tr -d '\n')" "$out"; then
    rm -rf "$out"
    fail "The synthetic token was in the files to upload. Nothing is uploaded."
  fi
}

kw_install() {
  local mnt="$work/mnt"
  facts sw_vers
  facts uname -m
  build_ui
  mkdir -p "$mnt"
  within 60 hdiutil attach -readonly -nobrowse -mountpoint "$mnt" "$1" >/dev/null || fail "The .dmg does not mount."
  within 60 ditto "$mnt/adomap.app" "$app" || fail "The app cannot be copied."
  hdiutil detach "$mnt" >/dev/null || true
  xattr -dr com.apple.quarantine "$app" || true
  facts codesign -d --verbose=2 "$app"
}

saved_by_cli() {
  reset "$1"
  within 40 "$cli" login <"$work/token" || problem "adomap-cli login failed."
}

# Opens the app and takes a picture each second at first, then the state with the question open.
kw_open() {
  within 40 open "$app" || note "[$1] open: exit $?"
  for n in 1 2 3; do
    sleep 1
    picture "$out/shots/$1-${n}s.png"
  done
  sleep 5
  look "$1-8s"
  note "RESULT [$1] password question: $(yesno asked)"
  note "RESULT [$1] project loaded: $(yesno loaded)"
  tree adomap "$1"
}

kw_fill() {
  local pid
  pid=$(pid_of SecurityAgent)
  within 20 "$work/ui" fill "${pid:-0}" <"$work/keychain-password" >"$work/fill.txt" 2>&1 || true
}

kw_denied() {
  press SecurityAgent Deny || true
  sleep 2
  look "$1-2s"
  note "RESULT [$1] asked again 2 s after Deny: $(yesno asked)"
  sleep 20
  look "$1-22s"
  note "RESULT [$1] asked again 22 s after Deny: $(yesno asked)"
  tree adomap "$1"
}

kw_always() {
  saved_by_cli kwa
  kw_open always-1-question
  answer_always always-2
  note "RESULT [always] project loaded: $(yesno loaded)"
  stop_app
  close_questions
  put_cache_aside
  kw_open always-3-later-start
  stop_app
}

kw_deny() {
  saved_by_cli kwb
  kw_open deny-1-question
  kw_denied deny-2
  press adomap "Try again" || true
  sleep 4
  look deny-3-try-again
  note "RESULT [deny] asked after Try again: $(yesno asked)"
  answer_always deny-4
  note "RESULT [deny] project loaded at the end: $(yesno loaded)"
  stop_app
  close_questions
}

# Answers Allow until no question comes for a while, and counts.
count_allow() {
  local n=0
  for _ in $(seq 25); do
    sleep 4
    windows "$1" >/dev/null
    if ! asked; then
      sleep 5
      windows "$1" >/dev/null
      asked || break
    fi
    n=$((n + 1))
    [[ "$n" -gt 4 ]] || picture "$out/shots/$1-question-$n.png"
    kw_fill
    press SecurityAgent Allow >/dev/null || true
  done
  look "$1-end"
  note "COUNT [$1] questions answered with Allow: $n, still asked: $(yesno asked), saved data: $(yesno loaded)"
}

# Leaves the app alone for some automatic refreshes (30 s in this test build) and counts questions.
leave_alone() {
  local n=0 before all
  all=$(requests "") before=$(requests workitemsbatch)
  for _ in $(seq 25); do
    sleep 4
    windows "$1" >/dev/null
    asked || continue
    n=$((n + 1))
    [[ "$n" -gt 1 ]] || picture "$out/shots/$1-question.png"
    kw_fill
    press SecurityAgent Allow >/dev/null || true
  done
  look "$1-end"
  note "COUNT [$1] questions in 100 s without touching the app: $n, workitemsbatch requests: $(($(requests workitemsbatch) - before)), all requests: $(($(requests "") - all))"
}

kw_allow_once() {
  touch "$work/pats-no-teams"
  saved_by_cli kwt
  kw_open no-teams-1-question
  count_allow no-teams-start
  leave_alone no-teams-automatic
  command rm "$work/pats-no-teams"
  stop_app
  close_questions
  saved_by_cli kwc
  kw_open once-1-question
  count_allow once-start
  leave_alone once-automatic
  press adomap Refresh || true
  count_allow once-refresh
  within 40 "$cli" login <"$work/token2" || problem "second adomap-cli login failed."
  within 20 open -a Finder || true
  sleep 2
  within 20 open "$app" || true
  count_allow once-second-login
  press adomap Refresh || true
  count_allow once-second-login-refresh
  : >"$work/pats"
  leave_alone once-refused-automatic
  cat "$work/token" "$work/token2" >"$work/pats"
  leave_alone once-recovered-automatic
  : >"$work/pats"
  leave_alone once-refused-second
  press adomap Refresh || true
  count_allow once-refused-refresh
  cat "$work/token" "$work/token2" >"$work/pats"
  leave_alone once-accepted-automatic
  press adomap Refresh || true
  count_allow once-accepted-refresh
  within 40 "$cli" logout || true
  leave_alone once-after-logout
  stop_app
  close_questions
}

# Answers with the given button until no question comes for a while, and counts.
count_answers() {
  local tag="$1" button="$2" n=0
  for _ in $(seq 25); do
    sleep 4
    windows "$tag" >/dev/null
    if ! asked; then
      sleep 5
      windows "$tag" >/dev/null
      asked || break
    fi
    n=$((n + 1))
    if [[ "$n" -le 3 ]]; then
      picture "$out/shots/$tag-question-$n.png"
      tree SecurityAgent "$tag-question-$n"
      note "TEXT [$tag] question $n: $(grep -oE 'AXStaticText .*' "$out/tree-$tag-question-$n.txt" | sed 's/AXStaticText *//' | tr '\n' ' ')"
    fi
    kw_fill
    press SecurityAgent "$button" >/dev/null || true
  done
  look "$tag-end"
  note "COUNT [$tag] questions answered with $button: $n, still asked: $(yesno asked), project loaded: $(yesno loaded)"
}

leave_alone_for() {
  local tag="$1" rounds="$2" n=0 before
  before=$(requests workitemsbatch)
  for _ in $(seq "$rounds"); do
    sleep 10
    windows "$tag" >/dev/null
    asked || continue
    n=$((n + 1))
    [[ "$n" -gt 1 ]] || picture "$out/shots/$tag-question.png"
    kw_fill
    press SecurityAgent Allow >/dev/null || true
  done
  look "$tag-end"
  note "COUNT [$tag] questions in about $((rounds * 10)) s without touching the app: $n, workitemsbatch requests: $(($(requests workitemsbatch) - before))"
}

says_waiting() {
  note "RESULT [$1] the window says it waits for the keychain: $(yesno grep -q 'waiting for the sign-in saved in the keychain' "$out/tree-$1.txt")"
}

signature() {
  local f tag="$1" name same
  for f in "$app" "$cli"; do
    name=$(basename "$f")
    note "SIGN [$tag] $name: $(codesign -d --verbose=4 "$f" 2>&1 | grep -E '^(Identifier|CodeDirectory|Timestamp|Authority=(Developer ID Cert|Apple Root))' | tr '\n' ';')"
    note "SIGN [$tag] $name requirement: $(codesign -d -r- "$f" 2>/dev/null)"
    note "SIGN [$tag] $name entitlements: $(codesign -d --entitlements - --xml "$f" 2>/dev/null | wc -c | tr -d ' ') bytes"
    note "SIGN [$tag] $name notarized Developer ID: $(codesign --verify --strict --check-notarization -R='notarized and anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13]' "$f" 2>&1 && echo ok)"
    note "SIGN [$tag] $name identifier: $(codesign --verify -R="identifier \"$identifier\"" "$f" 2>&1 && echo ok)"
  done
  same=no
  [[ "$(codesign -d --verbose=2 "$app" 2>&1 | grep '^TeamIdentifier=')" != "$(codesign -d --verbose=2 "$cli" 2>&1 | grep '^TeamIdentifier=')" ]] || same=yes
  note "SIGN [$tag] same team in both: $same"
  note "SIGN [$tag] verify --deep --strict: $(codesign --verify --deep --strict "$app" 2>&1 && echo ok)"
}

s_signature() {
  local mnt="$work/mnt-sig" real="$app"
  learn_signer "$1"
  [[ "$(wc -l <"$work/hide.sed" | tr -d ' ')" == 2 ]] || fail "The signer of the .dmg cannot be read."
  facts sw_vers
  facts uname -m
  facts spctl --status
  facts shasum -a 256 "$1"
  build_ui
  mkdir -p "$mnt"
  note "SIGN [dmg] notarized Developer ID: $(codesign --verify --strict --check-notarization -R='notarized and anchor apple generic and certificate leaf[field.1.2.840.113635.100.6.1.13]' "$1" 2>&1 && echo ok)"
  note "SIGN [dmg] stapler: $(xcrun stapler validate "$1" 2>&1 | tail -n 1)"
  note "SIGN [dmg] spctl: $(spctl --assess --type open --context context:primary-signature --verbose=2 "$1" 2>&1 | tr '\n' ' ')"
  within 60 hdiutil attach -readonly -nobrowse -mountpoint "$mnt" "$1" >/dev/null || fail "The .dmg does not mount."
  app="$mnt/adomap.app"
  cli="$app/Contents/MacOS/adomap-cli"
  signature app
  note "SIGN [app] stapler: $(xcrun stapler validate "$app" 2>&1 | tail -n 1)"
  note "SIGN [app] spctl: $(spctl --assess --type execute --verbose=2 "$app" 2>&1 | tr '\n' ' ')"
  note "SIGN [app] architectures: $(lipo -archs "$app/Contents/MacOS/adomap") / adomap-cli: $(lipo -archs "$cli")"
  find "$app" -type f | sed "s|$mnt/||" | tee -a "$out/facts.txt"
  note "FILE licences: $(find "$app" -name THIRD_PARTY_LICENSES.txt -size +1k | sed "s|$mnt/||") $(find "$app" -name THIRD_PARTY_LICENSES.txt -exec wc -c {} + | awk '{print $1}') bytes"
  app="$real"
  hdiutil detach "$mnt" >/dev/null || true
}

s_first_open() {
  drag_install "$1" first
  first_open first-open
  note "TEXT [first-open] $(grep -oE 'AX(StaticText|Button) .*' "$out/tree-first-open.txt" 2>/dev/null | sed -E 's/AX(StaticText|Button) *//' | tr '\n' '|')"
  note "RESULT [first-open] it is the normal downloaded question: $(yesno grep -qi 'downloaded from the internet' "$out/tree-first-open.txt")"
  stop_app
  close_questions
  within 40 open "$app" || true
  sleep 8
  look second-open
  note "RESULT [second-open] macOS asked again: $(yesno grep -q 'window: CoreServicesUIAgent' "$work/windows.txt")"
  stop_app
  in_terminal terminal-cli
}

# The runner's own login keychain, whose password this script does not know: only "no question" can be seen here.
s_login_keychain() {
  local before account
  account="$(cat "$work/url")/DefaultCollection"
  before=$(security default-keychain -d user | tr -d ' "')
  note "[login] default keychain: $(basename "$before")"
  keychain="$before"
  : >"$work/keychain-password"
  put_cache_aside
  within 40 "$cli" login <"$work/token" || problem "[login] adomap-cli login failed."
  within 30 security dump-keychain -a "$before" 2>/dev/null >"$work/dump-login.txt" || true
  note "[login] team rule in the keychain: $(perl -pe 's/((?:[0-9a-fA-F]{2}){40,})/pack("H*",$1)/ge' "$work/dump-login.txt" | grep -a -c "teamid:$(team)") lines"
  kw_open login-cli-saves-app-reads
  note "COUNT [login-cli-saves-app-reads] question: $(yesno asked), project loaded: $(yesno loaded)"
  quiet_refreshes login-cli-saves-app-reads
  stop_app
  close_questions
  within 40 "$cli" logout || problem "[login] adomap-cli logout failed."
  put_cache_aside
  save_in_app login-app-saves
  stop_app
  quiet_cli login-app-saves-cli-reads
  within 40 "$cli" logout || true
}

quiet_refreshes() {
  local n=0
  for _ in 1 2 3; do
    press adomap Refresh >/dev/null || true
    sleep 6
    windows "$1" >/dev/null
    ! asked || n=$((n + 1))
  done
  note "COUNT [$1] questions seen after three Refresh: $n"
}

quiet_cli() {
  local pid rc=0
  within 40 "$cli" export --format json --refresh >"$work/$1.json" 2>"$work/$1.err" &
  pid=$!
  sleep 10
  look "$1"
  note "COUNT [$1] adomap-cli asks: $(yesno asked)"
  if asked; then
    tree SecurityAgent "$1"
    kw_fill
    press SecurityAgent Allow || close_questions
  fi
  wait "$pid" || rc=$?
  note "RESULT [$1] adomap-cli exit $rc, items: $(jq '.snapshot.items | length' "$work/$1.json" 2>/dev/null)"
}

s_share() {
  saved_by_cli share1
  item_rule share-cli-saved
  kw_open share-cli-saves-app-reads
  note "COUNT [share-cli-saves-app-reads] question: $(yesno asked), project loaded: $(yesno loaded)"
  quiet_refreshes share-cli-saves-app-reads
  quiet_cli share-cli-reads-own
  within 40 "$cli" login <"$work/token" || true
  within 20 open -a Finder || true
  sleep 2
  within 20 open "$app" || true
  sleep 8
  look share-login-while-open
  note "COUNT [share-login-while-open] question: $(yesno asked)"
  reset share2
  save_in_app share-app-saves
  item_rule share-app-saved
  stop_app
  quiet_cli share-app-saves-cli-reads
  put_cache_aside
  kw_open share-app-reads-own
  note "COUNT [share-app-reads-own] question: $(yesno asked), project loaded: $(yesno loaded)"
  stop_app
  close_questions
}

s_features() {
  local view mark pdf id
  id=$(cat "$work/project-id")
  mark="$data/cache/$id-mark.json"
  reset features
  within 40 "$cli" login <"$work/token" || problem "adomap-cli login failed."
  within 40 open "$app" || true
  for _ in $(seq 30); do loaded && break; sleep 1; done
  sleep 8
  look features-start
  tree adomap features-start
  for view in Sprint Rollup Waves Roadmap Attention Table Overview; do
    press adomap "$view" || problem "[tabs] $view cannot be opened"
    sleep 5
    picture "$out/shots/tab-$view.png"
    note "RESULT [tab-$view] the app runs: $(yesno test -n "$(app_pid)")"
  done
  press adomap "Mark as read" || problem "[mark] Mark as read cannot be pressed"
  sleep 5
  look mark-saved
  note "RESULT [mark] the file is there: $(yesno test -s "$mark") $(wc -c <"$mark" 2>/dev/null | tr -d ' ') bytes"
  shasum "$mark" >"$work/mark.sha" || true
  stop_app
  within 40 open "$app" || true
  sleep 12
  look mark-after-restart
  tree adomap mark-after-restart
  note "RESULT [mark] same file after a restart: $(yesno shasum -s -c "$work/mark.sha")"
  note "TEXT [mark] $(grep -A14 'What changed' "$out/tree-mark-after-restart.txt" | grep -oE 'AXStaticText .*' | sed 's/AXStaticText *//' | tr '\n' ' ' | head -c 500)"
  press adomap "Export report" || problem "[report] Export report cannot be pressed"
  sleep 15
  look report-dialog
  press adomap "Save PDF" || problem "[report] Save PDF cannot be pressed"
  sleep 15
  look report-save-dialog
  tree adomap report-save-dialog
  touch "$work/before-save"
  press adomap Save || press com.apple.appkit.xpc.openAndSavePanelService Save || problem "[report] the Save dialog could not be answered"
  sleep 8
  look report-saved
  pdf=$(find "$HOME" -name '*.pdf' -newer "$work/before-save" -not -path "$HOME/Library/*" 2>/dev/null | head -n 1)
  note "RESULT [report] file: $(basename "${pdf:-none}")"
  if [[ -n "$pdf" ]]; then
    cp "$pdf" "$out/report.pdf"
    note "RESULT [report] $(head -c 8 "$pdf"), $(wc -c <"$pdf" | tr -d ' ') bytes, pages: $(mdls -raw -name kMDItemNumberOfPages "$pdf" 2>/dev/null)"
    within 30 qlmanage -t -s 1000 -o "$out/shots" "$pdf" >/dev/null 2>&1 || true
  fi
  stop_app
  note "RESULT [crash] reports: $(crash_reports | wc -l | tr -d ' ')"
}

# update TAG OLD-DMG NEW-DMG SAVED-BY(app|cli) ANSWER [long]
s_update() {
  local tag="$1" old="$2" new="$3" by="$4" answer="$5" long="${6:-}"
  reset "$tag"
  install_old "$old" "$tag-old"
  signature "$tag-old" >/dev/null
  if [[ "$by" == app ]]; then
    save_in_app "$tag-old-saves"
  else
    within 40 "$cli" login <"$work/token" || problem "[$tag] login with the old adomap-cli failed."
  fi
  item_rule "$tag-old"
  stop_app
  close_questions
  put_cache_aside
  drag_install "$new" "$tag-new"
  first_open "$tag-new-first-open"
  # Counted from a normal start, not from the first open with its own question.
  stop_app
  close_questions
  put_cache_aside
  kw_open "$tag-start"
  ! asked || says_waiting "$tag-start"
  count_answers "$tag-start" "$answer"
  quiet_refreshes "$tag-refresh"
  if [[ -n "$long" ]]; then
    leave_alone_for "$tag-automatic" 66
  fi
  stop_app
  kw_open "$tag-restart"
  count_answers "$tag-restart" "$answer"
  stop_app
  close_questions
  quiet_cli "$tag-cli"
  item_rule "$tag-end"
  close_questions
}

s_deny() {
  reset deny
  install_old "$1" deny-old
  within 40 "$cli" login <"$work/token" || problem "[deny] login with the old adomap-cli failed."
  drag_install "$2" deny-new
  xattr -dr com.apple.quarantine "$app"
  put_cache_aside
  kw_open deny-start
  ! asked || says_waiting deny-start
  kw_denied deny
  press adomap "Try again" || true
  sleep 4
  look deny-try-again
  note "RESULT [deny] asked after Try again: $(yesno asked)"
  stop_app
  close_questions
}

s_collect() {
  local f
  find "$out" -type f \( -name '*.txt' -o -name '*.log' -o -path '*/traces/*' -o -path '*/crash-reports/*' \) -print0 |
    while IFS= read -r -d '' f; do
      hide <"$f" >"$work/hidden" && cat "$work/hidden" >"$f"
    done
}

case "${1:-}" in
  signature) s_signature "${2:?}" ;;
  first) s_first_open "${2:?}" ;;
  server) start_server "${2:?}" ;;
  login) s_login_keychain ;;
  share) s_share ;;
  features) s_features ;;
  update) shift && s_update "$@" ;;
  deny) s_deny "${2:?}" "${3:?}" ;;
  collect)
    collect
    s_collect
    ;;
  *)
    echo "unknown step" >&2
    exit 2
    ;;
esac

[[ ! -s "$problems" ]] || exit 1
