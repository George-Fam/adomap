# Test server VM

A throw-away Azure DevOps Server in a Windows VM, so the app can be checked against a real server. Everything here is synthetic. Use `example.com` names and a test CA you make yourself. Never point this at a production server.

**Status:** the guide and `Seed-Scenario.ps1` were written without a Windows VM or an Azure DevOps Server. Neither has been run. Expect to fix details on first use, and report what you changed.

Every version, size or requirement below is a claim to **check against Microsoft's requirements page** for the exact release you install.

## 1. Free host memory first

The host has about 30 GB of RAM and a full swap. The VM needs 12 GB of real memory.

- Close browsers, IDEs and containers. Check with `free -h` and `ps aux --sort=-rss | head`.
- Clear swap once memory is free: `sudo swapoff -a && sudo swapon -a` (needs enough free RAM to absorb the swap contents; check `free -h` first).
- Do not start the VM while swap is still full: the host will stall.
- Optional: back the guest with huge pages, or lower `vm.swappiness`. Not required.

## 2. Create the VM (KVM/QEMU)

Sizing (check against Microsoft's requirements page for Azure DevOps Server and SQL Server):

- 4 vCPU, 12 GB RAM, 60-100 GB disk (qcow2, thin provisioned).
- A supported Windows Server release (check against Microsoft's requirements page). Use an evaluation ISO from Microsoft; do not use a licence key that is not yours.

Packages (names vary by distro): `qemu-full` or `qemu-system-x86`, `libvirt`, `virt-manager`, `edk2-ovmf`, `swtpm`. Also download the virtio-win driver ISO.

```sh
qemu-img create -f qcow2 ado-test.qcow2 80G
virt-install --name ado-test --memory 12288 --vcpus 4 \
  --cpu host-passthrough --disk path=ado-test.qcow2,bus=virtio \
  --cdrom WindowsServer.iso \
  --disk path=virtio-win.iso,device=cdrom \
  --network network=default,model=virtio \
  --os-variant win2k22 --boot uefi --tpm backend.type=emulator
```

`--os-variant` must match your ISO (`osinfo-query os`). During setup, load the virtio storage driver from the second CD. Take a snapshot after the clean install and again after each major step below.

Give the VM a fixed address (DHCP reservation in the libvirt network) so the hostname stays stable.

## 3. Windows setup (workgroup)

1. Keep the machine in a workgroup. Do not join a domain. Authentication will be NTLM with a local account.
2. Set the computer name to something like `ADO-TEST`.
3. Create a local administrator for installing, and a local user for the app (for example `testuser`). Use test passwords only.
4. Install Windows updates, then snapshot.
5. On the host, map the name in `/etc/hosts`: `192.0.2.10 ado-test.example.com` (use your VM address).

## 4. SQL Server Express

Azure DevOps Server needs a supported SQL Server edition. Express is enough for a small test server (check against Microsoft's requirements page, including the Express database size limit and which SQL Server versions are supported by 25H2).

1. Install a supported SQL Server Express version with the Database Engine only. Mixed mode is not required; Windows authentication is enough.
2. Use the default instance (`MSSQLSERVER`) or a named instance `SQLEXPRESS`. Remember the choice for the next step.
3. Cap SQL Server memory (for example 3-4 GB) so the VM keeps room for the web tier.
4. Express usually lacks full-text search by default. Check against Microsoft's requirements page whether the install needs it; if not, skip it.

## 5. Install Azure DevOps Server 25H2

1. Download the Azure DevOps Server 25H2 installer from Microsoft (check the release name and requirements page; do not rely on this file for the version).
2. Run it and start the configuration wizard. Choose a basic or standard-single-server configuration.
3. Point it at the local SQL Server instance.
4. Service account: for a test server, "Network Service" or a local account is fine.
5. Skip search, reporting and lab features. They are not used by the app.
6. Create a collection. The scenario expects the default collection name `DefaultCollection` (see `tools/scenario/scenario.json`).
7. Keep HTTP on port 8080 for first sign-in and checking. Switch to HTTPS in the next section.

Snapshot when the web portal opens in the VM.

## 6. HTTPS with a test CA

The app verifies TLS and trusts the OS store plus an optional PEM file. So the server certificate must chain to a CA you make and trust. Never disable verification.

Make the CA and server certificate on the host with OpenSSL (synthetic names only):

```sh
mkdir -p pki && cd pki
openssl req -x509 -newkey rsa:4096 -sha256 -days 825 -nodes \
  -keyout test-ca.key -out test-ca.pem -subj "/CN=Synthetic Test CA"
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr \
  -subj "/CN=ado-test.example.com"
printf "subjectAltName=DNS:ado-test.example.com\nextendedKeyUsage=serverAuth\n" > san.ext
openssl x509 -req -in server.csr -CA test-ca.pem -CAkey test-ca.key -CAcreateserial \
  -sha256 -days 397 -extfile san.ext -out server.pem
openssl pkcs12 -export -inkey server.key -in server.pem -out server.pfx
```

Keep `test-ca.key` and `server.key` private and out of the repository. Do not commit anything from `pki/`.

On the VM:

1. Copy `test-ca.pem` over and import it into "Trusted Root Certification Authorities" (local machine). Import `server.pfx` into "Personal" (local machine).
2. In the Azure DevOps Server Administration Console, edit the site bindings: add an HTTPS binding on 443 using the imported certificate, host name `ado-test.example.com`. Then set the public URL to `https://ado-test.example.com/`. Check the current console steps in Microsoft's documentation.
3. Open port 443 in Windows Firewall. Forward or bridge the port to the host.

On the host, for the app: either add `test-ca.pem` to the OS trust store, or give the app the PEM path in its settings.

Check from the host: `curl --cacert pki/test-ca.pem https://ado-test.example.com/DefaultCollection/_apis/projects` (it should return 401, not a TLS error).

## 7. NTLM and a personal access token

- In a workgroup the server uses NTLM for browser sign-in with the local account. PAT use does not need domain setup.
- PATs for on-premises servers are available in the user profile menu ("Personal access tokens"). Check against Microsoft's documentation for your release.
- Create a PAT for the seed user with the scopes: Work Items (read & write), Project and Team (read, write & manage), and Process (read, write & manage) for the process calls. Check scope names against the portal. The seed user must also be a collection administrator or have process-edit rights.
- Use a short expiry. Store it in an environment variable, not in a file. The app itself needs only read scopes (Work Items: read).
- The app sends the PAT as HTTP Basic with an empty user name. See `AGENTS.md` for the rules on tokens.

## 8. Seed the scenario

`Seed-Scenario.ps1` builds the project in `tools/scenario/scenario.json`: the inherited process (custom types and states, a portfolio level), the project, iterations with dates, work items, parent and dependency links. It writes `key-id-map.json` (scenario key to server ID).

**It writes to the server.** It refuses to run without an explicit `-ServerUrl` and the `-ConfirmTestServer` switch. The PAT is read from `ADO_SEED_PAT` and is never printed.

```powershell
$env:ADO_SEED_PAT = Read-Host "Test PAT"     # visible; prefer a secure prompt
./Seed-Scenario.ps1 -ServerUrl https://ado-test.example.com/DefaultCollection -ConfirmTestServer
```

Options: `-ScenarioPath`, `-MapPath`, `-PatEnvVar`, `-ApiVersion` (default `7.1`; check which API versions your server supports), `-SkipAssignee`, `-Force`.

Notes and known gaps:

- **Not run.** The REST calls follow public docs from memory. The least certain parts are marked in the script: the `inherits` value for the custom portfolio behavior, adding states to system types on an inherited process, and assigning identities that do not exist on a workgroup server (use `-SkipAssignee` if it fails).
- Re-running is refused when the map file (`-MapPath`, default `key-id-map.json` in the current directory) already exists, because work items would be created twice. Revert the VM snapshot to start clean, or pass `-Force` to run anyway (the process, project and iterations are reused; all work items are created again and the map is overwritten).
- Custom type and level names come from `tools/scenario/scenario.json` (`process.types[].custom`, `process.backlogs`), not from the script.
- Custom fields (`process.fields` entries starting with `Custom.`, e.g. `Custom.RiskLevel`) are created when missing and added to every scenario type. UNVERIFIED, like the rest.
- Optional item values: `blockedReason`, `externalOwner` (as text, not an identity), `targetDate` and `rank` (Stack Rank) are set, on types that have the field after the field step (the script adds Target Date and Stack Rank to every scenario type; a value is skipped with a warning when its type lacks the field). UNVERIFIED.
- **Not seeded:** `changedDate`, `stateChangeDate` and `closedDate`. The server sets Changed Date on every save (pass 2 adds links, which changes it again), and the state change and closed dates come from process rules that `bypassRules` skips. On the VM these are the seeding dates or empty, so stale, carry-over and closed-date views will not match the mock there. Check them against the mock instead.
- Work items are created with `bypassRules` so that the state and the creation order do not matter. That needs permission on the server; it is acceptable only on a test server.
- If the process or backlog level calls fail, create the process by hand in the portal (Organization settings, Process), then rerun. The script reuses what it finds.

## 9. Check the app

Point the app at `https://ado-test.example.com/DefaultCollection`, with the project `Atlas` and the seeded PAT (read scope is enough). Compare what the app shows with `tools/scenario/scenario.json`, including the deliberate edge cases listed in `tools/scenario/README.md`. Record anything that differs from the mock server as a finding.

## 10. Check the server's answers (issue #15)

`check-server.sh` asks the server the questions the mock answers from guesses: the error for an unsupported `api-version`, the answer to a wrong PAT and to no credentials, the link types and which link ends appear in the data, and whether the system processes match the presets in `src-tauri/presets/`. It runs on Linux or macOS with `curl` and `jq`, against the VM or any server you may read.

```sh
ADOMAP_PAT=... tools/vm/check-server.sh --url https://ado-test.example.com/DefaultCollection --project Atlas --cacert pki/test-ca.pem
```

Without `ADOMAP_PAT` the script asks for the token and does not show it. It sends `GET` requests, plus `POST` to the WIQL and `workitemsbatch` endpoints only, and never prints the token or work item content. The PAT needs Work Items (read); the process comparison may also need Process (read). If that part answers 401 or 403, add that scope.

Read the output before you share it: custom link type names and server error messages can name your organisation.
