# Test server VM

Reference for running checks and seeding against the disposable Azure DevOps Server KVM guest (`ado-test`).

## What the VM is

- Windows Server 2025 (evaluation), SQL Server 2025 Express, and Azure DevOps Server 25H2 (TfsConfig 20.0) in a local KVM guest (`ado-test`, 12 GB RAM, 4 vCPUs, workgroup).
- Fixed libvirt IP `192.168.122.50`, hostname `ado-test.example.com`, HTTPS on port 443 with a synthetic test CA (`pki/test-ca.pem`).
- Everything is synthetic. Never point these scripts at a production server. Keep ISOs, disk images, keys, and `0600` PAT files outside the repo (for example `~/vms/ado-test/`).

## Start safely

Check host memory before starting the 12 GB guest. Require at least **16 GiB `MemAvailable`** in `/proc/meminfo` (clear heavy swap first if needed so the host does not stall):

```sh
awk '/MemAvailable/ {print $2/1024/1024 " GiB"}' /proc/meminfo
virsh -c qemu:///system start ado-test
```

## Seed the scenario

`Seed-Scenario.ps1` **writes to the server**. It reads `tools/scenario/scenario.json`, requires `-ServerUrl` and `-ConfirmTestServer`, and reads the `adoadmin` PAT (`app_token` scope) from `ADO_SEED_PAT`:

```sh
cat /etc/ssl/certs/ca-certificates.crt pki/test-ca.pem > pki/bundle.pem
SSL_CERT_FILE=pki/bundle.pem pwsh -NoProfile -Command \
  '$env:ADO_SEED_PAT = (Get-Content -Raw secrets/seed.pat).Trim(); ./tools/vm/Seed-Scenario.ps1 -ServerUrl https://192.168.122.50/tfs/DefaultCollection -ConfirmTestServer'
```

Useful flags:

- `-SkipItems`: creates missing processes, types, states, levels, fields, projects, and teams without touching items or `key-id-map.json`.
- `-TeamSettingsOnly`: adds missing areas, teams, and team settings, and moves mapped items to their areas (needs `key-id-map.json`).
- `-SetupOnly`: creates everything up to team settings and stops before work items.
- `-Force`: bypasses the `key-id-map.json` re-run guard (otherwise revert the `ado-installed` snapshot before re-seeding).

Grant `testuser` read access to each seeded project (`Atlas`, `Borealis`, `Cygnus`) inside the guest with `TFSSecurity.exe /g+ "[<Project>]\Readers" n:ADO-TEST\testuser /collection:https://ado-test.example.com/DefaultCollection`.

## Seed edit history (clock steps)

WIQL `ASOF` and `workitemsbatch` `asOf` use the server's clock, so `seed-history.sh` replays `revisions` into a new project (default `Meridian`) while stepping the guest clock. It **writes to the server and changes the guest clock**: take a snapshot first while the VM is shut off.

```sh
virsh -c qemu:///system snapshot-create-as ado-test pre-timetravel
virsh -c qemu:///system start ado-test
tools/vm/seed-history.sh --ssh ~/vms/ado-test/ssh.sh \
  --server-url https://ado-test.example.com/tfs/DefaultCollection \
  --project Meridian --state-out ./history-state.json --confirm-test-server
```

- **Clock restore:** disables `w32time` and `vmictimesync`, and on exit (including failure or Ctrl-C) sets the guest clock back to host UTC, restores both services, starts `w32time`, and runs `w32tm /resync /force`.
- **Resume:** saves progress to `C:\seed-history\history-state.json`. Re-runs resume there; delete that file for a fresh project.
- **Auth and TLS:** runs inside the guest with Windows auth (NTLM, since real-time PATs are not valid at past dates) and pins the HTTPS binding cert for time-validity errors only.

## Run checks

- **Desktop app:** connect to `https://192.168.122.50/tfs`, collection `DefaultCollection`, project `Atlas`, CA file `pki/test-ca.pem`, and the `testuser` PAT (`vso.work` scope).
- **Read-only server checks:**

```sh
ADOMAP_PAT="$(cat secrets/read.pat)" tools/vm/check-server.sh \
  --url https://ado-test.example.com/DefaultCollection --project Atlas --cacert pki/test-ca.pem
```

Review output before sharing (custom link names and server errors can name your server).

## Pitfalls

- **Virtual directory:** the server answers under `/tfs` (`https://192.168.122.50/DefaultCollection` returns 404).
- **No history in `Seed-Scenario.ps1`:** `bypassRules` does not seed `changedDate`, `stateChangeDate`, or `closedDate`. Use `seed-history.sh` or `tools/mock` for history and date-based views.
- **New team HTTP 500:** a team created via REST has no backlog iteration and returns `TF400497` until one is set (`Seed-Scenario.ps1` sets the project root first).
- **Server 25H2 quirks:** custom type reference names become `<ProcessName>.<Type>`, custom level categories become `Custom.<guid>`, and adding `Completed` hides `Closed` (one `Completed` state per type). `Seed-Scenario.ps1` does not set team `workingDays` or `daysOff` yet.
- **SQL Server clock lag:** `GETUTCDATE()` lags the OS clock for a few seconds after a clock step. `Seed-History.ps1` waits until they match within 1 second (`-SqlInstance`, default `.\SQLEXPRESS`).
- **Windows OpenSSH:** key sessions lack DPAPI credentials (run installers and `TfsConfig` via scheduled task) and stdin EOF hangs (`seed-history.sh` copies files as chunked base64).
