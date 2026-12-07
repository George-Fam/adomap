# Test server VM

A throw-away Azure DevOps Server in a Windows VM, so the app can be checked against a real server. Everything here is synthetic. Use `example.com` names and a test CA you make yourself. Never point this at a production server.

**Status:** first run on a Linux KVM host with Windows Server 2025 (evaluation), SQL Server 2025 Express and Azure DevOps Server (the 25H2 release, TfsConfig assembly version 20.0). Steps 1-8 were run as written here; the notes say what differed from the first draft.

Every version, size or requirement below is a claim to **check against Microsoft's requirements page** for the exact release you install.

## 1. Free host memory first

The host has about 30 GB of RAM and a full swap. The VM needs 12 GB of real memory.

- Close browsers, IDEs and containers. Check with `free -h` and `ps aux --sort=-rss | head`.
- Clear swap once memory is free: `sudo swapoff -a && sudo swapon -a` (needs enough free RAM to absorb the swap contents; check `free -h` first).
- Do not start the VM while swap is still full: the host will stall.
- With zswap (`cat /sys/module/zswap/parameters/enabled` is `Y`), `free` overstates swap: most swapped pages sit compressed in RAM (`Zswapped` in `/proc/meminfo`). Then go by `MemAvailable` in `/proc/meminfo` (at least 16 GiB for a 12 GB guest).
- Optional: back the guest with huge pages, or lower `vm.swappiness`. Not required.

## 2. Create the VM (KVM/QEMU)

Requirements, as checked on Microsoft's requirements page (December 2026): Azure DevOps Server (25H2) supports Windows Server 2025 and 2022, and SQL Server 2025 and 2022 (Express, Standard, Enterprise). Recheck for the release you install.

Downloads (official Microsoft links; the evaluation licences apply, no product key is used):

- Windows Server 2025 evaluation ISO, en-US: `https://go.microsoft.com/fwlink/?linkid=2293312&clcid=0x409&culture=en-us&country=us` (about 6 GB).
- Azure DevOps Server ISO, from the [download page](https://learn.microsoft.com/azure/devops/server/download/azuredevopsserver) (row "Azure DevOps Server", not the RC): `https://go.microsoft.com/fwlink/?LinkId=2330654` (about 3.6 GB).
- SQL Server Express bootstrapper: `https://go.microsoft.com/fwlink/p/?linkid=2216019` (now SQL Server 2025 Express, `SQL2025-SSEI-Expr.exe`).

Keep all of it outside the repository, for example in `~/vms/ado-test/`.

Sizing: 4 vCPU, 12 GB RAM, 100 GB thin qcow2. Configuration took about 15 minutes at this size.

Use legacy BIOS boot, a SATA disk and an `e1000e` NIC. Windows has inbox drivers for both, so no virtio driver ISO is needed, and BIOS boot from CD does not wait for "press any key" when the disk is empty (UEFI does, which breaks an unattended install).

With `qemu:///system`, QEMU runs as its own user and must be able to reach the files. If they live under a `0750` home directory, grant traverse only: `setfacl -m u:libvirt-qemu:x,u:qemu:x ~` (the user name depends on the distribution), and `chmod 711` the VM directories.

Fixed address: reserve one in the default network (no root needed for a member of the `libvirt` group):

```sh
virsh -c qemu:///system net-update default add ip-dhcp-host \
  "<host mac='52:54:00:ad:0e:50' name='ado-test' ip='192.168.122.50'/>" --live --config
```

Unattended Windows install: put `autounattend.xml` at the root of a second, small ISO (`xorriso -as mkisofs -J -R -V CFG -o cfg.iso cfg/`). Setup reads it from any CD drive. The file must:

- pick the image by index (`/IMAGE/INDEX`). On the 2025 evaluation ISO: 1 Standard Core, 2 Standard (Desktop Experience), 3 Datacenter Core, 4 Datacenter (Desktop Experience). Index 2 was used.
- partition disk 0 as one active MBR NTFS partition (BIOS boot).
- give no product key (the evaluation media need none).
- set `ComputerName` `ADO-TEST`, create the local admin and the test user (`LocalAccounts`), auto-log on once, and run a first-logon script from the CD.

The first-logon script used here enables the built-in OpenSSH server (preinstalled on Server 2025, service disabled), installs a host public key in `C:\ProgramData\ssh\administrators_authorized_keys` (ACL: Administrators and SYSTEM only), sets PowerShell as the SSH shell, and runs `Enable-PSRemoting`. After that the guest is driven from the host with `ssh`/`scp`. The answer file holds test passwords in clear text: keep it and its ISO `0600` outside the repository.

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

`virsh screenshot ado-test shot.ppm` shows progress without a viewer. The install took about 10 minutes to the first SSH login. Then shut the guest down and take an offline snapshot: `virsh snapshot-create-as ado-test os-installed`.

## 3. Windows setup (workgroup)

1. Keep the machine in a workgroup. Do not join a domain. Authentication will be NTLM with a local account.
2. Computer name `ADO-TEST`, a local administrator for installing (here `adoadmin`), and a local user for the app (here `testuser`). Test passwords only.
3. Windows updates are optional for a throw-away VM; they were skipped.
4. **SSH key sessions have no DPAPI credentials.** SQL Server setup fails in them with "There was an error generating the XML document" (`CryptographicException: Access is denied` in `Detail.txt`). Run installers and `TfsConfig` as a scheduled task under the admin account with its password (`Register-ScheduledTask -User ... -Password ... -RunLevel Highest`, start it, wait until it is no longer `Running`).
5. On the host, the name is needed only for the browser. Either add `192.168.122.50 ado-test.example.com` to `/etc/hosts` (root), or use `curl --resolve ado-test.example.com:443:192.168.122.50`. With an IP entry in the certificate (section 6), `https://192.168.122.50/` works too. In the guest, map the name to `127.0.0.1` in `C:\Windows\System32\drivers\etc\hosts`.

## 4. SQL Server Express

SQL Server 2025 Express, Database Engine and Full-Text (Azure DevOps Server asks for Full-Text; the Express "Core" media includes it):

```powershell
SQL2025-SSEI-Expr.exe /ACTION=Download /MEDIAPATH=C:\sqlmedia /MEDIATYPE=Core /QUIET
C:\sqlmedia\SQLEXPR_x64_ENU.exe /q /x:C:\sqlsetup
C:\sqlsetup\setup.exe /Q /ACTION=Install /FEATURES=SQLEngine,FullText /INSTANCENAME=SQLEXPRESS `
  /SQLSYSADMINACCOUNTS='BUILTIN\Administrators' /IACCEPTSQLSERVERLICENSETERMS /UPDATEENABLED=0 `
  /TCPENABLED=1 /SQLSVCSTARTUPTYPE=Automatic
```

`/MEDIATYPE=Advanced` is rejected by the 2025 bootstrapper ("Invalid value 'Advanced'"). Run `setup.exe` as a scheduled task (section 3). Memory was not capped; the VM ran without trouble at 12 GB.

## 5. Install Azure DevOps Server 25H2

1. Mount the ISO in the guest and run `AzureDevOps.exe /Silent`. It installs to `C:\Program Files\Azure DevOps Server\`.
2. Generate the answer file, edit it, then configure (as a scheduled task, section 3):

   ```powershell
   $tfs = 'C:\Program Files\Azure DevOps Server\Tools\TfsConfig.exe'
   & $tfs unattend /create /type:NewServerBasic /unattendfile:C:\cfg\basic.ini
   # edit basic.ini, see below
   & $tfs unattend /configure /unattendfile:C:\cfg\basic.ini /verify
   & $tfs unattend /configure /unattendfile:C:\cfg\basic.ini
   ```

   Values changed from the generated defaults:

   ```ini
   SqlInstance=ADO-TEST\SQLEXPRESS
   StartTrial=True
   SendFeedback=False
   UrlHostNameAlias=ado-test.example.com
   SiteBindings=https:*:443::My:<thumbprint of the imported server certificate>
   PublicUrl=https://ado-test.example.com/
   EnableSshService=False
   ```

   The defaults already give `NewServerBasic`, `ServiceAccountName=NT AUTHORITY\LOCAL SERVICE` (workgroup), no search, and `CollectionName=DefaultCollection`.
3. **SiteBindings:** a list with both an HTTP and an HTTPS binding (`http:*:80:;https:*:443:...`) is rejected ("The following input is not in a valid form: SiteBindings. Reason: Invalid value"). An HTTP-only binding fails verification when `PublicUrl` is HTTPS. A single HTTPS binding passes, with or without a host name. With no host name, requests by IP address are served too. So import the certificates (section 6) before configuring, and configure HTTPS directly.
4. `/configure` prints little; on failure it exits with code 100. Run with `/verify` first, and read the log under `C:\ProgramData\Microsoft\Azure DevOps\Server Configuration\Logs\`.

Then take an offline snapshot (`ado-installed`).

## 6. HTTPS with a test CA

The app verifies TLS and trusts the OS store plus an optional PEM file. So the server certificate must chain to a CA you make and trust. Never disable verification.

Make the CA and server certificate on the host with OpenSSL (synthetic names only). The IP entry lets the host reach the server by address without `/etc/hosts`:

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

Keep `test-ca.key` and `server.key` private and out of the repository. Do not commit anything from `pki/`.

On the VM, before section 5:

```powershell
Import-Certificate -FilePath test-ca.pem -CertStoreLocation Cert:\LocalMachine\Root
Import-PfxCertificate -FilePath server.pfx -CertStoreLocation Cert:\LocalMachine\My -Password (Read-Host -AsSecureString)
New-NetFirewallRule -Name https-in -DisplayName 'HTTPS 443' -Protocol TCP -LocalPort 443 -Direction Inbound -Action Allow
```

The VM is on the libvirt NAT network, which the host reaches directly; no port forwarding is needed.

On the host, for the app: either add `test-ca.pem` to the OS trust store, or give the app the PEM path in its settings.

Check from the host: `curl --cacert pki/test-ca.pem https://192.168.122.50/DefaultCollection/_apis/projects` (it should return 401, not a TLS error).

## 7. NTLM and a personal access token

- In a workgroup the server uses NTLM for browser sign-in with the local account. PAT use does not need domain setup. An unauthenticated request gets `WWW-Authenticate: Bearer`, `Basic` and `NTLM`.
- In the portal, PATs are under the user menu, "Personal access tokens".
- Without a browser, a PAT can be made with the endpoint the portal uses, signed in with NTLM as the user who will own it. Run it in the guest (PowerShell does NTLM; the host `curl` may lack it):

  ```powershell
  $body = @{ displayName = 'read-work'; scope = 'vso.work'; validTo = (Get-Date).AddDays(30).ToString('o'); allOrgs = $false } | ConvertTo-Json
  $r = Invoke-RestMethod -Method Post -Uri 'https://ado-test.example.com/_apis/token/sessiontokens?api-version=5.0-preview.1' `
    -Credential (Get-Credential ADO-TEST\testuser) -Body $body -ContentType 'application/json'
  [IO.File]::WriteAllText('C:\cfg\read.pat', $r.token)   # never print it; copy it off and delete it
  ```

  Not a documented API. The token it returns is about 800 characters (a signed token, not the 52-character kind); it works as the password of HTTP Basic like any PAT.
- Seed token: owned by the admin, scope `app_token` (full access) was used. Narrower scopes (Work Items read & write, Project and Team manage, Process manage) were not tried. App token: scope `vso.work` (Work Items, read) is enough for everything the app and `check-server.sh` call, including `_apis/projects` and `_apis/work/processes`.
- The app's user must see the project: `TFSSecurity.exe /g+ "[Atlas]\Readers" n:ADO-TEST\testuser /collection:https://ado-test.example.com/DefaultCollection` (in `C:\Program Files\Azure DevOps Server\Tools`), after seeding.
- Use a short expiry. Keep tokens in `0600` files outside the repository or in environment variables. The app sends the PAT as HTTP Basic with an empty user name. See `AGENTS.md` for the rules on tokens.

## 8. Seed the scenario

`Seed-Scenario.ps1` builds the project in `tools/scenario/scenario.json`: the inherited process (custom types and states, a portfolio level), the project, iterations with dates, work items, parent and dependency links. It writes `key-id-map.json` (scenario key to server ID).

**It writes to the server.** It refuses to run without an explicit `-ServerUrl` and the `-ConfirmTestServer` switch. The PAT is read from `ADO_SEED_PAT` and is never printed.

```powershell
$env:ADO_SEED_PAT = Read-Host "Test PAT"     # visible; prefer a secure prompt
./Seed-Scenario.ps1 -ServerUrl https://ado-test.example.com/DefaultCollection -ConfirmTestServer
```

It runs with PowerShell 7 on the Linux host. .NET there reads the trust store from `SSL_CERT_FILE`, so point it at the system bundle plus the test CA, and use the address in the certificate:

```sh
cat /etc/ssl/certs/ca-certificates.crt pki/test-ca.pem > pki/bundle.pem
SSL_CERT_FILE=pki/bundle.pem pwsh -NoProfile -Command \
  '$env:ADO_SEED_PAT = (Get-Content -Raw secrets/seed.pat).Trim(); ./Seed-Scenario.ps1 -ServerUrl https://192.168.122.50/DefaultCollection -ConfirmTestServer'
```

The full run (process, project, 35 items, links) takes about a minute. Take a snapshot after it (`seeded`).

Options: `-ScenarioPath`, `-MapPath`, `-PatEnvVar`, `-ApiVersion` (default `7.1`; check which API versions your server supports), `-SkipAssignee`, `-Force`.

Notes and known gaps:

- **Run once on Azure DevOps Server 25H2 (api-version 7.1), from a clean `ado-installed` snapshot, with no warnings.** Fixes from that run: system types (Epic, Feature, User Story, Task) get an inherited copy first (`POST workitemtypes` with `inheritsFrom` and an `icon`), states are added without an `order` (the server rejects an order that breaks the category sequence, VS403085), types join a level with `POST` (not `PUT`), the requirement level is `System.RequirementBacklogBehavior`, and the default team is set to show every backlog level (a new team hides Epics and new portfolio levels, and the app leaves hidden levels out).
- What the server does differently from `scenario.json` (the seed cannot change these):
  - Custom type reference names are `<ProcessNameWithoutSpaces>.<Type>` (e.g. `SyntheticAgile.Initiative`), not `Custom.Initiative`. The custom level's category is `Custom.<guid>`, not `Custom.InitiativeCategory`.
  - Adding the `Completed` state (Completed category) hides the inherited `Closed` state: a type has one Completed-category state.
  - Inherited states the scenario does not list stay: Feature keeps `Resolved`, and a new custom type starts with `New`, `Active`, `Closed` (so External Dependency keeps `Active`).
  - In the system Agile process, `Resolved` on Epic, Feature and User Story is in the **InProgress** category, not Resolved. Only Bug's `Resolved` is in the Resolved category.
  - The task level holds Task and Bug, and the requirement level lists its types alphabetically.
  - `AssignedTo` takes a display name that matches no identity (with `bypassRules`): it comes back as `{ "displayName": "...", "uniqueName": null }` with no descriptor. `-SkipAssignee` was not needed.
- The re-run guard checks only the map file given by `-MapPath`. A run with another map path creates every work item again. Revert the snapshot instead.
- Custom type and level names come from `tools/scenario/scenario.json` (`process.types[].custom`, `process.backlogs`), not from the script.
- Custom fields (`process.fields` entries starting with `Custom.`) are created when missing and added to every scenario type, as are Target Date and Stack Rank. Verified: blocked reason, external owner, target date and rank are set on the items.
- **Not seeded:** `changedDate`, `stateChangeDate` and `closedDate`. The server sets Changed Date on every save (pass 2 adds links, which changes it again), and the state change and closed dates come from process rules that `bypassRules` skips. On the VM these are the seeding dates or empty, so stale, carry-over and closed-date views will not match the mock there. Check them against the mock instead.
- Work items are created with `bypassRules` so that the state and the creation order do not matter. That needs permission on the server; it is acceptable only on a test server.

## 9. Check the app

Point the app at `https://ado-test.example.com/` (or `https://192.168.122.50/` without a hosts entry), collection `DefaultCollection`, project `Atlas`, the test CA as the PEM file, and the read PAT (`vso.work`). Compare what the app shows with `tools/scenario/scenario.json`, including the deliberate edge cases listed in `tools/scenario/README.md`. Record anything that differs from the mock server as a finding.

## 10. Check the server's answers (issue #15)

`check-server.sh` asks the server the questions the mock answers from guesses: the error for an unsupported `api-version`, the answer to a wrong PAT and to no credentials, the link types and which link ends appear in the data, and whether the system processes match the presets in `src-tauri/presets/`. It runs on Linux or macOS with `curl` and `jq`, against the VM or any server you may read.

```sh
ADOMAP_PAT=... tools/vm/check-server.sh --url https://ado-test.example.com/DefaultCollection --project Atlas --cacert pki/test-ca.pem
```

Without `ADOMAP_PAT` the script asks for the token and does not show it. It sends `GET` requests, plus `POST` to the WIQL and `workitemsbatch` endpoints only, and never prints the token or work item content. The PAT needs Work Items (read) only: on Server 25H2 that scope was enough for every check, including the process comparison.

Read the output before you share it: custom link type names and server error messages can name your organisation.
