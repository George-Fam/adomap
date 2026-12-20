# Setup

How to connect the adomap desktop app to your Azure DevOps Server, set up a process profile, and verify a download.

## First run

On first launch, adomap opens the **Connect to Azure DevOps Server** dialog. You can open it again later from **Settings** in the toolbar.

1. Enter **Server URL**, including any virtual directory, such as `https://tfs.example.com/tfs`.
2. Enter **Collection** (default `DefaultCollection`) and **Project**.
3. Choose **Authentication**: **Personal access token** or **Windows integrated (experimental)**.
4. Leave **API version** at `7.1`, or enter the version your server supports. adomap probes lower versions (`7.0`, `6.0`, `5.0`) if the server rejects it.
5. If you use a token, paste it into **Token**.
6. Choose **Save**.

Plain HTTP requires **Allow plain HTTP**. It sends your token unencrypted, so use it only on a network you trust.

After you connect, adomap opens **Profile** so you can set up the process profile. You can add more projects later from **Projects** in the toolbar.

## Process profile

The profile tells adomap which work item types, states, fields, and links your project uses.

- Choose **Detect process** to read them from the server.
- Or choose **Load preset**, pick a bundled preset, and choose **Use preset**.
- Review the levels, types, and states, make any edits, and choose **Save profile**.

After **Detect process**, the dialog shows a one-line summary (such as the closest preset and counts of levels and types). It lists items to inspect under **Check** (with **Review** buttons), missing settings under **Not detected: set by hand** (with **Set** buttons), and collapsed **Detection details**.

When a new version of adomap adds an optional profile field (such as **Activated date**), a refresh fills it in from the server if the server has it, saves the profile, and shows a notice once. A field you set is never overwritten, and a field you empty is not filled again.

You can edit the profile, set a collection default, or export and import profile JSON from **Profile** in the toolbar.

## Personal access token

Create a personal access token in the web portal of your Azure DevOps Server under your user settings. adomap never needs write scopes.

Give the token these scopes:

- **Work Items (Read)**: required for work items, queries, iterations, and project lookup.
- **Project and Team (Read)**: needed for the project list in **Projects** and the team switcher (**Scope**).
- **Extension Data (Read)**: needed only by `adomap-cli` when it reads shared profiles saved by the web extension ([cli.md](cli.md)).

The desktop app stores the token in the operating system keyring only, never in a file, cache, or log. Choose **Forget token** in **Settings** to remove it.

## Windows integrated sign-in

Choose **Windows integrated (experimental)** under **Authentication** in **Settings** to sign in without a token.

- **Windows**: uses SSPI (`Negotiate`, or `NTLM` if the server offers only NTLM) with your Windows session.
- **Linux**: uses GSSAPI (Kerberos over SPNEGO) with your `kinit` ticket cache.
- **macOS**: not supported.

## Internal CA certificate

adomap always verifies TLS certificates. There is no option to ignore certificate errors.

If your server uses an internal certificate authority (CA), use either option:

- Install the CA certificate in your operating system trust store. adomap uses that store by default.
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

If adomap does not work with your server, turn on **Diagnose mode** in **Settings** or start the app with `--diagnose`. adomap writes a redacted trace of every request and response. See [diagnose.md](diagnose.md).
