# Setup

How to connect adomap to Azure DevOps Server or Azure DevOps Services, install the web extension, set up a process profile, and verify a download.

## Desktop app: first run

On first launch, adomap opens the **Connect to Azure DevOps** dialog. You can open it again later from **Settings** in the toolbar.

1. Enter **Server or organization URL**:
   - **Azure DevOps Services**: enter `https://dev.azure.com/<organization>` (or a legacy `https://<organization>.visualstudio.com` address, which adomap normalizes to `https://dev.azure.com` with **Collection** set to `<organization>`).
   - **Azure DevOps Server**: enter your server root including any virtual directory, such as `https://tfs.example.com/tfs`.
2. Enter **Collection** (`DefaultCollection` on Server by default, or your organization name on Services) and **Project**.
3. Choose **Authentication**:
   - **Personal access token** (Server and Services)
   - **Microsoft Entra ID** (Services only)
   - **Windows account** (Server only, Windows)
   - **Kerberos ticket (experimental)** (Server only, Linux)
4. Leave **API version** at `7.1`, or enter the version your server supports. adomap probes lower versions (`7.0`, `6.0`, `5.0`) if the server rejects it.
5. Complete sign-in: paste your token into **Token** and choose **Save**, or choose **Sign in with Microsoft** for Entra ID.

Plain HTTP (Server only) requires **Allow plain HTTP**. It sends your token unencrypted, so use it only on a network you trust.

After you connect, adomap opens **Profile** so you can set up the process profile. You can add more projects later from **Projects** in the toolbar.

## Sign in

Saving a new token (including a renewed token for the same account), forgetting it, changing the sign-in type, or signing in with Entra ID clears the saved work item data, so the next load is fresh.

### Personal access token (Server and Services)

Create a personal access token (PAT) in your Azure DevOps user settings. adomap never needs write scopes.

Give the token these scopes:

- **Work Items (Read)**: required for work items, queries, iterations, and project lookup.
- **Project and Team (Read)**: needed for the project list in **Projects** and the team switcher (**Scope**).
- **Extension Data (Read)**: needed only by `adomap-cli` when it reads shared profiles saved by the web extension ([cli.md](cli.md)).

The desktop app stores the token in the OS keyring only, never in a file, cache, or log. Choose **Forget token** in **Settings** to remove it.

At start, the system may ask for permission or a password to read the saved sign-in. macOS treats the app and `adomap-cli` from the same signed download as one program, so sharing the sign-in no longer asks. An earlier `adomap-cli` sign-in or an unsigned build can still prompt. Choose **Always Allow** to stop the question on later starts too, or **Allow** to stop it until adomap quits. On Linux, the dialog asks for the password of a locked keyring. If you refuse, adomap offers **Try again**.

### Microsoft Entra ID (Services only)

Choose **Microsoft Entra ID** under **Authentication** in **Settings**, then select **Sign in with Microsoft**.

- adomap opens your browser to sign in with a work or school account, then returns to the app. Personal Microsoft accounts are not supported by Azure DevOps for this sign-in; use a personal access token instead.
- If browser sign-in cannot work on your machine, select **Use a code instead** (the device-code fallback, also used by `adomap-cli login --entra`). Some organizations block device-code sign-in.
- adomap stores the refresh token in the OS keyring only. Choose **Forget token** in **Settings** to sign out.

### Windows account and Kerberos ticket (Server only)

Sign in to Azure DevOps Server without a token under **Authentication** in **Settings**. Requires HTTPS.

- **Windows**: choose **Windows account**. Uses the signed-in user's Windows account via SSPI (`Negotiate`, or `NTLM` only if the server offers only NTLM).
- **Linux**: choose **Kerberos ticket (experimental)**. Uses your `kinit` Kerberos ticket via GSSAPI (Kerberos over SPNEGO).
- **macOS**: not supported. This option is not shown on macOS; if a settings file already holds it, **Settings** marks it as not available so you can pick another option.

#### Kerberos with an alias host name

If your server URL uses a DNS alias (CNAME) or load balancer name whose HTTP service principal name (SPN) is registered only on the real host name, Kerberos sign-in fails because the client requests `HTTP/<alias>`. When you cannot change the server or URL, set **Kerberos SPN** in **Settings** (visible when **Authentication** is **Windows account** on Windows or **Kerberos ticket (experimental)** on Linux).

- **Accepted form**: `HTTP/<host>` or `HTTP/<host>:<port>` (uppercase `HTTP`, ASCII DNS labels, optional port 1 to 65535, no spaces, at most 255 characters). Do not include `@REALM`; the realm comes from `krb5.conf` on Linux and from Active Directory on Windows. Example: `HTTP/tfs01.corp.example.com`.
- **When set**: Windows excludes NTLM at the security-package level (`!ntlm`), passes the SPN straight through as the SSPI target name, and requires Kerberos with mutual authentication. Linux imports the SPN as a Kerberos principal name without DNS canonicalization and uses the Kerberos mechanism directly instead of SPNEGO so no other mechanism (such as `gss-ntlmssp`) can be chosen. If the server offers only NTLM, sign-in fails instead of falling back to NTLM. When the Kerberos sign-in fails or the server refuses it before it completes, the error notes the SPN as one thing to check, because the system reports the same generic error for a wrong or unregistered SPN as for other problems. Other failures (such as network or certificate errors, an NTLM-only server, or a refusal after Kerberos succeeds) do not add that note.
- **Restrictions**:
  - **Same domain only**: the SPN host must match the server URL host or share the same multi-label parent domain (for example, `tfs.corp.example.com` allows `HTTP/tfs01.corp.example.com`, not `HTTP/corp.example.com` or `HTTP/other.org`). An SPN override cannot be used when the server URL is an IP address. Note that the check does not use the Public Suffix List, so a server directly under a two-label public suffix (such as `example.co.uk`) allows any host under that suffix (`<name>.co.uk`).
  - **Settings only**: configured only in desktop **Settings** (no CLI option or environment variable). `adomap-cli` uses the SPN saved in the app's settings.
  - **Kerberos only**: applied only to Kerberos under `Negotiate`, never to NTLM, PAT, or Entra ID.
- **Confirmation and server changes**: when you save a new or changed SPN (or change the server URL while using **Windows account** or **Kerberos ticket (experimental)**), **Settings** validates the form first so a refused SPN (such as one in another domain) shows its error right away, and displays the confirmation step with the server host and service principal only when the values pass. Changing the server URL while using another sign-in method clears any saved SPN. Only use an SPN given to you by your administrator.

Prefer a server-side fix when available: register the alias SPN in Active Directory (`setspn -S HTTP/<alias> <account>`), connect using the canonical host name in the server URL, or (on Linux) configure `dns_canonicalize_hostname` in `krb5.conf`.

For server administrators: install the January 2026 security update (CVE-2026-20929) and set IIS Extended Protection (`extendedProtection tokenChecking`) to **Required** on the Azure DevOps Server site. Extended Protection binds the client's authenticator to the TLS channel, so a ticket relayed to another server is rejected when that server requires it.

## Web extension install

The web extension runs as a hub under **Boards -> adomap** and provides dashboard widgets. It uses your browser session, stores no token, and sends requests only to your server or organization.

### Azure DevOps Services

Install the extension from the Visual Studio Marketplace if it is shared with your organization:

1. Open **Organization settings -> Extensions -> Shared**.
2. Select **adomap** and choose **Install**.
3. Open any project's **Boards** menu and choose **adomap**.

### Azure DevOps Server

A collection administrator installs the extension once per collection:

1. Download `adomap-extension.vsix` from the Releases page of this repository.
2. Open **Collection settings -> Extensions** (or **Manage extensions -> Browse local extensions**).
3. Upload `adomap-extension.vsix` to the local gallery and install it into the collections that need it.
4. Open any project's **Boards** menu and choose **adomap**.

## Process profile

In Azure DevOps, a process defines the work item types, states, fields, and levels of a project. A profile tells adomap how to read them.

### Set up a project

Open **Profile** and choose how to start:

- Choose **Detect process** to read settings from the server.
- Choose **Load preset**, pick a bundled preset, and choose **Use preset**. A preset is always for this project only.

After **Detect process**, adomap shows a one-line summary with the closest preset and level and type counts, **Needs review** with **Review** buttons, **Not detected: set manually** with **Set** buttons, and collapsed **Detection details**.

Under **Not detected: set manually**, quick-pick chips list custom items not in any built-in preset:

- **Custom states:** for **Which states mean blocked**.
- **Custom types:** for **Which types represent work outside the team**.
- **Custom text fields:** for **Blocked reason field** and **External owner field**.

Detection also finds the **Blocked flag (Yes/No)** field (`Microsoft.VSTS.CMMI.Blocked`, used by CMMI and Scrum tasks).

Under **Levels**, **Hide in \<project\>** hides a level in this project only and changes no profile. The first detection ticks this checkbox for the levels that the default team of the project hides in Azure DevOps. If all levels are hidden, every view says so and offers **Open Profile**.

Review the settings, make any edits, and save. The save button names whom you save for, and saving refreshes project data. If a process has no profile yet, the first save after detection gives it the detected profile. If you chose **This project** and made edits, this project gets its own copy too, and the button says so.

When you first open a project whose process has a profile while other projects on it use another, adomap asks once: use the process profile, or copy another project's.

### Who your changes affect

Under **Edit profile for**, choose who receives your changes:

- **This project**: only this project changes. If it used the process profile, it gets its own copy.
- **The process**: every project using the process profile changes.
- **All … projects sharing this profile**: shown when projects share a profile on purpose, and it is not the profile of their process.

A project with its own profile can switch back with **Use process profile…**. adomap lists what the project will lose first.

**Load previous version** loads the prior version, or the project's own profile after switching back. Nothing is saved until you save.

### Daily checks and process changes

Once a day per project, after a refresh, adomap checks the process against the profile in use. It only reads, changes nothing, and stays quiet on failure.

If something changed, a top bar shows how many changes need review and which parts of adomap a **Yes** would affect. Choose **Review**, or click the cross to dismiss it. The cross hides it only for you in this browser or app, and only for the changes shown then. A later change brings the bar back. Others are still asked, and **Detect again…** in **Profile** still lists those changes.

Choosing **Review** opens **Changes to review**, with a **Yes** or **No** question per change:

- A new, renamed, moved, or removed state, type, level, link type, or field.
- A state still used by items though not in the process. Answering **Yes** asks what it counts as.
- A level that the default team of the project hides in Azure DevOps. This question is for this project only.
- A project that moved to another process while using its own profile.

Answering **Yes** or **No** closes a question for everyone on the profile; unanswered ones stay open. **Later** closes the dialog without saving, and the bar stays. The heading and save button name whom the answers count for: all projects on the process, all sharing the profile, or this project only.

**For \<project\> only…** opens **Changes for \<project\> only**, a second list of unanswered questions. Tick the ones for this project and save. Answers already chosen in **Changes to review** save first, for all projects. This project then gets its own copy, while other projects and their questions stay unchanged. If someone else saved meanwhile, nothing is overwritten. adomap says so, and you can save again.

In **Profile**, **Detect again…** lists process changes. Select the lines you want and choose **Apply**. Your other settings stay, nothing is saved until you save, and a message says if nothing changed.

When a new version of adomap adds an optional field, such as **Activated date**, adomap fills it in from the server for that visit: on refresh in the desktop app, or when the hub opens in the web extension. A notice appears once per start in the desktop app, or once per browser in the web extension. Saving the field is also a question in **Changes to review**, and you can save in **Profile**. Set fields are not overwritten, and emptied fields are not filled again.

If a project moves to another process, the desktop app notices at the next refresh and says so, while the web extension follows automatically. Projects on a process profile switch to the new one. Projects with their own keep it, and adomap asks whether to switch if the new process has one.

### Defaults, older profiles, and JSON

In the web extension, a project without its own or a process profile uses the collection default. A main-view notice names it. Close it to hide it in this browser unless the default changes, or choose **Detect a profile**, review, and save. Nothing is saved before that. Dashboard widgets show **default profile** in the footer, or in the title tooltip when there is no footer.

While the daily check can run, the older "No field is set for `<fields>`..." banner no longer appears. It remains only when a project's process is unknown, or for profiles saved before adomap had shared profiles. Choose **Detect process** or dismiss it.

When a project's process is unknown, you can also set a collection default in **Profile**. Use **Export JSON** or **Download** to export a profile, or **Import pasted JSON** to import one for this project only.

## Internal CA certificate

adomap always verifies TLS certificates. There is no option to ignore certificate errors.

If your Azure DevOps Server uses an internal certificate authority (CA), use either option:

- Install the CA certificate in your OS trust store. adomap uses that store by default.
- Save the CA certificate as a PEM file and enter its path in **Settings** under **CA certificate (PEM file path)**. adomap trusts it in addition to the OS store.

## First-launch OS warnings

- **Windows**: Windows may show "Windows protected your PC". Choose **More info**, then **Run anyway**.
- **macOS**: macOS blocks the app because it is not notarized. Open **System Settings -> Privacy & Security** and choose **Open Anyway**, or run:

  ```sh
  xattr -dr com.apple.quarantine /Applications/adomap.app
  ```

## Verify a download

Every release package has a build provenance attestation from this repository's release workflow on `main`. Verify a file before you run it:

```sh
gh attestation verify <file> -R <owner>/adomap \
  --signer-workflow <owner>/adomap/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

You can also check the file against `SHA256SUMS` from the same release:

```sh
sha256sum -c --ignore-missing SHA256SUMS
```

## Troubleshooting

See [diagnose.md](diagnose.md) for common server and extension issues (Public URL mismatch, throttling) and how to capture a metadata-only Diagnose mode trace.
