#!/usr/bin/env bash
# Seeds the scenario's edit history into a TEST Azure DevOps Server by stepping the guest's clock.
#
# WRITES to the server and SETS THE GUEST'S CLOCK. Take a VM snapshot first. From the host:
#   1. turns off time sync in the guest (Windows Time service, Hyper-V time sync service),
#      recording their start types;
#   2. copies Seed-History.ps1, Seed-Scenario.ps1 and the scenario to C:\seed-history and runs
#      Seed-History.ps1 there, elevated, with the guest user's Windows sign-in;
#   3. always (also on failure or Ctrl-C) sets the guest clock to the host's UTC time, restores
#      both services' start types, starts the Windows Time service, forces a resync and prints
#      the guest-host clock difference;
#   4. copies the state file (the key -> id map) back to the host.
# A failed run can be re-run: Seed-History.ps1 resumes from C:\seed-history\history-state.json.
#
# Usage:
#   tools/vm/seed-history.sh --ssh ~/vms/ado-test/ssh.sh \
#     --server-url https://ado-test.example.com/tfs/DefaultCollection \
#     --project Meridian --state-out ./history-state.json --confirm-test-server
# --ssh names a command that runs its arguments as a PowerShell command line in the guest as an
# administrator (an ssh wrapper with key login). Extra arguments after -- go to Seed-History.ps1.
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
ssh_cmd='' url='' project='Meridian' state_out='history-state.json' confirm=0
extra=()
while [ $# -gt 0 ]; do
  case $1 in
    --ssh) ssh_cmd=$2; shift 2 ;;
    --server-url) url=$2; shift 2 ;;
    --project) project=$2; shift 2 ;;
    --state-out) state_out=$2; shift 2 ;;
    --confirm-test-server) confirm=1; shift ;;
    --) shift; extra=("$@"); break ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[ "$confirm" = 1 ] || { echo 'Refusing to run: pass --confirm-test-server (this writes to the server and steps the guest clock).' >&2; exit 2; }
[ -n "$ssh_cmd" ] && [ -n "$url" ] || { echo 'Need --ssh and --server-url.' >&2; exit 2; }
[[ $url =~ ^https?://[^/@[:space:]]+(/.*)?$ ]] || { echo 'server url must have no credentials' >&2; exit 2; }
[[ $project =~ ^[A-Za-z0-9\ _-]+$ ]] || { echo 'project: letters, digits, space, _ and - only' >&2; exit 2; }

g() { "$ssh_cmd" "$1" </dev/null 2> >(grep -v -E 'post-quantum|store now|openssh.com/pq|server may need' >&2); }

# Copies host file $1 to guest path $2: base64 in the command line, in chunks. (Windows OpenSSH
# does not pass the end of stdin through, so reading stdin to its end hangs.)
put() {
  local b64 tmp="$2.b64" i h
  b64=$(base64 -w0 "$1")
  g "New-Item -ItemType Directory -Force (Split-Path '$2') | Out-Null; Set-Content -NoNewline -Path '$tmp' -Value ''"
  for ((i = 0; i < ${#b64}; i += 6000)); do
    g "Add-Content -NoNewline -Path '$tmp' -Value '${b64:i:6000}'"
  done
  h=$(g "[IO.File]::WriteAllBytes('$2', [Convert]::FromBase64String((Get-Content -Raw '$tmp'))); Remove-Item '$tmp'; (Get-FileHash -Algorithm SHA256 '$2').Hash" | tr -d '\r')
  [ "${h,,}" = "$(sha256sum "$1" | cut -d' ' -f1)" ] || { echo "copy of $1 failed (hash mismatch)" >&2; exit 1; }
}

echo '== Guest time settings before'
before=$(g '$a = Get-Service w32time; $b = Get-Service vmictimesync -ErrorAction SilentlyContinue; "$($a.StartType) $($a.Status) $(if ($b) { $b.StartType } else { "none" })"' | tr -d '\r')
read -r w32_start w32_status hv_start <<<"$before"
echo "w32time: $w32_start ($w32_status); vmictimesync: $hv_start"
case $w32_start in Automatic|Manual|Disabled|AutomaticDelayedStart) ;; *) echo "unexpected w32time start type: $w32_start" >&2; exit 1 ;; esac

restore() {
  local rc=$?
  trap - EXIT INT TERM
  echo '== Restoring guest time'
  local now; now=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  local hv=''
  [ "$hv_start" != none ] && hv="Set-Service vmictimesync -StartupType $hv_start;"
  g "[void](Set-Date -Date ([datetime]::Parse('$now', [Globalization.CultureInfo]::InvariantCulture, 'AdjustToUniversal,AssumeUniversal').ToLocalTime())); Set-Service w32time -StartupType $w32_start; $hv if ('$w32_status' -eq 'Running') { Start-Service w32time; Start-Sleep 2; w32tm /resync /force | Out-Host }" || echo 'RESTORE FAILED: fix the guest clock and time services by hand.' >&2
  local gs; gs=$(g '[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()' | tr -d '\r') || gs=0
  echo "guest - host clock: $(( gs - $(date -u +%s) )) s"
  g '$a = Get-Service w32time; "w32time: $($a.StartType) ($($a.Status))"; w32tm /query /source' || true
  exit "$rc"
}
trap restore EXIT INT TERM

echo '== Turning off time sync'
g 'Set-Service w32time -StartupType Disabled; Stop-Service w32time -Force; if (Get-Service vmictimesync -ErrorAction SilentlyContinue) { Stop-Service vmictimesync -Force; Set-Service vmictimesync -StartupType Disabled }; (Get-Service w32time).Status'

echo '== Copying scripts'
root='C:\seed-history'
put "$here/Seed-History.ps1" "$root\\tools\\vm\\Seed-History.ps1"
put "$here/Seed-Scenario.ps1" "$root\\tools\\vm\\Seed-Scenario.ps1"
put "$here/../scenario/scenario.json" "$root\\tools\\scenario\\scenario.json"

# The thumbprint of the certificate on the server's HTTPS binding: Seed-History.ps1 accepts it
# (and nothing else) while the clock is before its validity.
thumb=$(g 'Import-Module WebAdministration; @(Get-ChildItem IIS:\SslBindings | Where-Object { $_.Thumbprint })[0].Thumbprint' | tr -d '\r')
[[ $thumb =~ ^[0-9A-Fa-f]{40}$ ]] || { echo "could not read the HTTPS binding's certificate thumbprint" >&2; exit 1; }
echo "server certificate: $thumb"

echo '== Seeding (clock steps)'
args=''
for a in "${extra[@]+"${extra[@]}"}"; do
  # Keep parameter names unquoted because PowerShell treats quoted names as positional values.
  if [[ $a =~ ^-[A-Za-z]+$ ]]; then args+=" $a"; else args+=" '${a//\'/\'\'}'"; fi
done
g "Set-Location '$root'; & '$root\\tools\\vm\\Seed-History.ps1' -ServerUrl '$url' -ConfirmTestServer -ConfirmClockSteps -Project '$project' -StatePath '$root\\history-state.json' -PinnedCertThumbprint '$thumb'$args"

g "Get-Content -Raw '$root\\history-state.json'" > "$state_out"
echo "state (key -> id map) copied to $state_out"
