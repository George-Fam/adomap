# Test server VM

A throw-away Azure DevOps Server in a Windows KVM guest for testing against a real server. Everything here is synthetic (`example.com`, self-made test CA). Never point this at a production server.

> Checked on Linux KVM with Windows Server 2025 (evaluation), SQL Server 2025 Express and Azure DevOps Server 25H2 (TfsConfig 20.0). Recheck Microsoft's requirements page for the release you install.

## 1. Host prep & downloads

- Ensure at least **16 GiB `MemAvailable`** (`/proc/meminfo`) for a 12 GB guest; clear heavy swap first (`sudo swapoff -a && sudo swapon -a`) so the host does not stall.
- Keep all ISOs, images and secrets outside the repo (e.g. `~/vms/ado-test/`). With `qemu:///system`, grant QEMU traverse access if needed (`setfacl -m u:libvirt-qemu:x,u:qemu:x ~` and `chmod 711` on the VM directory).
- Downloads (official Microsoft evaluation links, no product key needed):
  - Windows Server 2025 evaluation ISO (en-US, ~6 GB): `https://go.microsoft.com/fwlink/?linkid=2293312&clcid=0x409&culture=en-us&country=us`
  - Azure DevOps Server ISO (~3.6 GB, [download page](https://learn.microsoft.com/azure/devops/server/download/azuredevopsserver)): `https://go.microsoft.com/fwlink/?LinkId=2330654`
  - SQL Server 2025 Express bootstrapper: `https://go.microsoft.com/fwlink/p/?linkid=2216019`

## 2. Create the VM (KVM/QEMU)

Reserve a fixed DHCP address on the libvirt `default` network:

```sh
virsh -c qemu:///system net-update default add ip-dhcp-host \
  "<host mac='52:54:00:ad:0e:50' name='ado-test' ip='192.168.122.50'/>" --live --config
```

Prepare an unattended install ISO (`cfg.iso` via `xorriso -as mkisofs -J -R -V CFG -o cfg.iso cfg/`) containing `autounattend.xml` (`0600`, outside the repo):

- Select image index `2` (Standard Desktop Experience), one active MBR NTFS partition (BIOS boot), no product key.
- Set `ComputerName` `ADO-TEST`, create local admin (`adoadmin`) and test user (`testuser`) in a **workgroup** (no domain), and run a first-logon script that enables OpenSSH Server, installs your host public key into `C:\ProgramData\ssh\administrators_authorized_keys` (Administrators + SYSTEM ACL), sets PowerShell as the SSH shell, and runs `Enable-PSRemoting`.

Create and boot the guest (legacy BIOS + SATA + `e1000e` avoid virtio ISOs and UEFI "press any key" prompts):

```sh
qemu-img create -f qcow2 ado-test.qcow2 100G
virt-install --connect qemu:///system --name ado-test --memory 12288 --vcpus 4 \
  --cpu host-passthrough --machine q35 --boot cdrom,hd \
  --disk path=$PWD/ado-test.qcow2,bus=sata,format=qcow2 \
  --disk path=$PWD/ws2025-eval.iso,device=cdrom,bus=sata \
  --disk path=$PWD/cfg.iso,device=cdrom,bus=sata \
  --network network=default,model=e1000e,mac=52:54:00:ad:0e:50 \
  --os-variant win2k25 --graphics vnc,listen=127.0.0.1 --noautoconsole \
  --features hyperv.relaxed.state=on,hyperv.vapic.state=on,hyperv.spinlocks.state=on,hyperv.spinlocks.retries=8191 \
  --clock hypervclock_present=yes
```

Use `virsh screenshot ado-test shot.ppm` to monitor install (~10 min to SSH). Shut down and snapshot: `virsh snapshot-create-as ado-test os-installed`.

> **SSH DPAPI note:** SSH key sessions lack DPAPI credentials, which causes SQL Server setup and `TfsConfig` to fail. Run installers via a scheduled task under `adoadmin` with its password (`Register-ScheduledTask -User ... -Password ... -RunLevel Highest`).

## 3. Test CA & HTTPS certificate

Create a synthetic CA and server cert on the host (keep `*.key` private and outside the repo). Including `IP:192.168.122.50` lets the host connect without editing `/etc/hosts`:

```sh
mkdir -p pki && cd pki
openssl req -x509 -newkey rsa:4096 -sha256 -days 825 -nodes \
  -keyout test-ca.key -out test-ca.pem -subj "/CN=Synthetic Test CA"
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr \
  -subj "/CN=ado-test.example.com"
printf "subjectAltName=DNS:ado-test.example.com,IP:192.168.122.50\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature,keyEncipherment\nbasicConstraints=CA:FALSE\n" > san.ext
openssl x509 -req -in server.csr -CA test-ca.pem -CAkey test-ca.key -CAcreateserial \
  -sha256 -days 397 -extfile san.ext -out server.pem
openssl pkcs12 -export -inkey server.key -in server.pem -certfile test-ca.pem -out server.pfx \
  -keypbe AES-256-CBC -certpbe AES-256-CBC -macalg sha256
```

Import both on the guest **before** configuring Azure DevOps Server, open port 443, and map `127.0.0.1 ado-test.example.com` in `C:\Windows\System32\drivers\etc\hosts`:

```powershell
Import-Certificate -FilePath test-ca.pem -CertStoreLocation Cert:\LocalMachine\Root
Import-PfxCertificate -FilePath server.pfx -CertStoreLocation Cert:\LocalMachine\My -Password (Read-Host -AsSecureString)
New-NetFirewallRule -Name https-in -DisplayName 'HTTPS 443' -Protocol TCP -LocalPort 443 -Direction Inbound -Action Allow
```

## 4. Install SQL Server Express & Azure DevOps Server

Run SQL Server 2025 Express (`Core` media includes Full-Text; run `setup.exe` as a scheduled task):

```powershell
SQL2025-SSEI-Expr.exe /ACTION=Download /MEDIAPATH=C:\sqlmedia /MEDIATYPE=Core /QUIET
C:\sqlmedia\SQLEXPR_x64_ENU.exe /q /x:C:\sqlsetup
C:\sqlsetup\setup.exe /Q /ACTION=Install /FEATURES=SQLEngine,FullText /INSTANCENAME=SQLEXPRESS `
  /SQLSYSADMINACCOUNTS='BUILTIN\Administrators' /IACCEPTSQLSERVERLICENSETERMS /UPDATEENABLED=0 `
  /TCPENABLED=1 /SQLSVCSTARTUPTYPE=Automatic
```

Mount the Azure DevOps Server ISO, run `AzureDevOps.exe /Silent`, then configure (as a scheduled task):

```powershell
$tfs = 'C:\Program Files\Azure DevOps Server\Tools\TfsConfig.exe'
& $tfs unattend /create /type:NewServerBasic /unattendfile:C:\cfg\basic.ini
# edit basic.ini with the overrides below
& $tfs unattend /configure /unattendfile:C:\cfg\basic.ini /verify
& $tfs unattend /configure /unattendfile:C:\cfg\basic.ini
```

Overrides in `basic.ini` (use a single HTTPS binding; mixed HTTP+HTTPS is rejected):

```ini
SqlInstance=ADO-TEST\SQLEXPRESS
StartTrial=True
SendFeedback=False
UrlHostNameAlias=ado-test.example.com
SiteBindings=https:*:443::My:<thumbprint of server.pfx>
PublicUrl=https://ado-test.example.com/
EnableSshService=False
```

Check from the host (`curl --cacert pki/test-ca.pem https://192.168.122.50/tfs/DefaultCollection/_apis/projects` -> `401`), then snapshot (`ado-installed`). The server answers under the `/tfs` virtual directory: `https://192.168.122.50/DefaultCollection` is a 404 (checked on 2026-12-19).

## 5. Create PATs & seed the scenario

Create two short-lived PATs (via the portal or the guest PowerShell snippet below) and keep them in `0600` files outside the repo:
- **Seed PAT** (owned by `adoadmin`, scope `app_token`).
- **App PAT** (owned by `testuser`, scope `vso.work` — Work Items Read is sufficient for the app and `check-server.sh`).

```powershell
# Headless PAT creation inside the guest (undocumented portal endpoint, NTLM auth):
$body = @{ displayName = 'read-work'; scope = 'vso.work'; validTo = (Get-Date).AddDays(30).ToString('o'); allOrgs = $false } | ConvertTo-Json
$r = Invoke-RestMethod -Method Post -Uri 'https://ado-test.example.com/_apis/token/sessiontokens?api-version=5.0-preview.1' `
  -Credential (Get-Credential ADO-TEST\testuser) -Body $body -ContentType 'application/json'
[IO.File]::WriteAllText('C:\cfg\read.pat', $r.token)   # never print; copy off and delete
```

Seed `tools/scenario/scenario.json` from the Linux host with PowerShell 7 (`Seed-Scenario.ps1` **writes to the server** and requires `-ServerUrl` and `-ConfirmTestServer`; takes ~1 min):

```sh
cat /etc/ssl/certs/ca-certificates.crt pki/test-ca.pem > pki/bundle.pem
SSL_CERT_FILE=pki/bundle.pem pwsh -NoProfile -Command \
  '$env:ADO_SEED_PAT = (Get-Content -Raw secrets/seed.pat).Trim(); ./Seed-Scenario.ps1 -ServerUrl https://192.168.122.50/tfs/DefaultCollection -ConfirmTestServer'
```

To add the scenario's other projects, processes and teams to a server that is already seeded, run it again with `-SkipItems`: it creates only what is missing among processes, types, states, levels, fields, projects and teams, and leaves team settings, iterations, work items and the map file alone (the map guard does not apply). A run on a fully seeded server creates nothing.

```sh
SSL_CERT_FILE=pki/bundle.pem pwsh -NoProfile -Command \
  '$env:ADO_SEED_PAT = (Get-Content -Raw secrets/seed.pat).Trim(); ./Seed-Scenario.ps1 -ServerUrl https://192.168.122.50/tfs/DefaultCollection -ConfirmTestServer -SkipItems'
```

A server seeded before the scenario had `areas` and `teams` (team-scoped fetch) needs them added: run it again with `-TeamSettingsOnly` from the folder holding `key-id-map.json`. It creates the missing areas and the team `Atlas Data`, sets each team's sprints and area paths (removing sprints the scenario does not list, such as the process's default iterations, from the team only), moves the mapped items to their area, and creates no work item. It is safe to re-run. A team created through REST has no backlog iteration, and until one is set the server answers its backlog configuration with HTTP 500 TF400497 (`InvalidTeamSettingsException`); the script therefore sets each team's backlog iteration (the project root) before anything else about that team. Run to the end on the 25H2 server on 2026-12-19: it skipped what existed, set both teams' backlog iterations, area paths, backlogs and sprints, and moved 12 items to their area.

```sh
SSL_CERT_FILE=pki/bundle.pem pwsh -NoProfile -Command \
  '$env:ADO_SEED_PAT = (Get-Content -Raw secrets/seed.pat).Trim(); ./Seed-Scenario.ps1 -ServerUrl https://192.168.122.50/tfs/DefaultCollection -ConfirmTestServer -TeamSettingsOnly'
```

Grant `testuser` read access to the seeded project on the guest, then snapshot (`seeded`):

```powershell
& 'C:\Program Files\Azure DevOps Server\Tools\TFSSecurity.exe' /g+ "[Atlas]\Readers" n:ADO-TEST\testuser /collection:https://ado-test.example.com/DefaultCollection
```

## 6. Verify the app & server behaviour

- **App:** Connect to `https://192.168.122.50/tfs`, collection `DefaultCollection`, project `Atlas`, CA file `pki/test-ca.pem`, and the `vso.work` PAT. Compare against the edge cases in [tools/scenario/README.md](../scenario/README.md).
- **Server checks (read-only):** Verify `api-version` errors, auth errors, link types and preset parity:

```sh
ADOMAP_PAT=... tools/vm/check-server.sh --url https://ado-test.example.com/DefaultCollection --project Atlas --cacert pki/test-ca.pem
```

- **Project list and process template per project (#9):** the seed also creates `Borealis` (on `Synthetic Agile`, with a second team `Borealis Platform`) and `Cygnus` (on `Synthetic Basic`, inherited from Basic). Grant `testuser` read access to them as for `Atlas`, then open the app's project list and compare. Checked on 25H2:
  - `includeCapabilities=true` gives `capabilities.processTemplate.templateTypeId` and `templateName`; an inherited process reports its own id (`Atlas` and `Borealis` share one, `Cygnus` has another), for a Reader too.
  - `$top`/`$skip` page projects and teams. A partial projects page also carries an `x-ms-continuationtoken` header (the next skip); the app does not use it.
  - `teams` lists `id` and `name`; `defaultTeam.id` of the project matches one of them. For a missing or hidden project, `teams` answers 400 `ProjectDoesNotExistException` (VS800075) while the project answers 404; the app reports both as not found.
  - `projects/<id>/properties` is preview only (400 `VssInvalidPreviewVersionException` at 7.1) and its `System.Process Template` gave the same name (`Scrum`) for every project; only `System.ProcessTemplateType` was right. The app does not use it: a project whose capabilities lack the process shows an unknown process.

```sh
# Placeholders: <vm> is the VM's address, <id> a project id from the first call. The PAT is read
# from a 0600 file, never typed on the command line.
ado() { local r=$1; shift; printf 'user = ":%s"\n' "$(cat secrets/read.pat)" | curl -sS --cacert pki/test-ca.pem --config - "$@" "https://<vm>/DefaultCollection/_apis/$r"; }
ado 'projects?%24top=1&%24skip=1&api-version=7.1'
ado 'projects?%24top=1&api-version=7.1' -D - -o /dev/null   # x-ms-continuationtoken
ado 'projects/<id>?includeCapabilities=true&api-version=7.1'
ado 'projects/<id>/teams?api-version=7.1'
ado 'projects/00000000-0000-4000-8000-0000000000ff/teams?api-version=7.1'   # 400, VS800075
```

Review output before sharing (custom link names and server errors can name your organisation).

<details>
<summary>Server 25H2 quirks &amp; seeding notes</summary>

- **Seeding behaviour:** `Seed-Scenario.ps1` runs with `bypassRules` (acceptable on a test server only) and writes `key-id-map.json`. Re-run guard checks only `-MapPath`; revert the `ado-installed` snapshot instead of re-seeding, or pass `-SkipItems` to add only the missing processes, projects and teams.
- **Not seeded:** `changedDate`, `stateChangeDate` and `closedDate` are set or skipped by server rules/`bypassRules`, so stale, carry-over and closed-date views will not match the mock on the VM. Check those against `tools/mock`.
- **Differences from `scenario.json` enforced by Server 25H2:**
  - Custom type reference names become `<ProcessNameWithoutSpaces>.<Type>` (e.g. `SyntheticAgile.Initiative`); custom level categories become `Custom.<guid>`.
  - Adding `Completed` hides the inherited `Closed` state (one Completed-category state per type).
  - Inherited states not listed in the scenario stay (Feature keeps `Resolved`; new custom types start with `New`, `Active`, `Closed`).
  - In system Agile, `Resolved` on Epic/Feature/User Story is in the `InProgress` category (only Bug's `Resolved` is in `Resolved`).
  - Task level holds Task and Bug; requirement level sorts types alphabetically.
  - `AssignedTo` accepts synthetic display names under `bypassRules` (`-SkipAssignee` was not needed).
- **Install notes:** `/MEDIATYPE=Advanced` is rejected by SQL Server 2025 Express (`Core` works). `TfsConfig /configure` exits `100` on failure with details in `C:\ProgramData\Microsoft\Azure DevOps\Server Configuration\Logs\`. Headless PATs from `sessiontokens` are ~800-char signed tokens that work as HTTP Basic passwords like standard PATs.
- **Options for `Seed-Scenario.ps1`:** `-ScenarioPath`, `-MapPath`, `-PatEnvVar`, `-ApiVersion` (default `7.1`), `-SkipAssignee`, `-SkipItems`, `-TeamSettingsOnly`, `-Force`.

</details>
