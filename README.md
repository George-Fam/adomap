# adomap

A read-only desktop app (Tauri 2: Rust backend, TypeScript page) that shows the work items of a **self-hosted Azure DevOps Server** project as an interactive map: epics and features as columns, grouped by iteration, with dependency waves when `Dependency` links exist.

**Status: early release.** The Azure DevOps adapter (process detection and fetch), the settings and profile dialogs and the views (map, table, roadmap, waves, rollup, blockers, attention, sprint) are implemented. Personal access token authentication has been verified against a real server. Windows integrated authentication (NTLM/Kerberos) is not implemented yet.

## First run

On first launch the app opens the "Connect to Azure DevOps Server" dialog. It is also under **Settings**.

1. Enter the **Server URL**, including any virtual directory, for example `https://tfs.example.com/tfs`.
2. Enter the **Collection** (default `DefaultCollection`) and the **Project**.
3. Leave **Authentication** on "Personal access token". Windows integrated is listed as experimental and is not implemented yet.
4. Leave **API version** at `7.1`, or set the one your server supports. The app probes lower versions (7.0, 6.0, 5.0) if the server rejects it.
5. Paste your token into **Token** and choose **Save**. The token goes to the system keyring only. "Forget token" removes it.
6. Plain HTTP needs the **Allow plain HTTP** box. It sends the token unencrypted. Use it only on a network you trust.

Then open **Profile**. The profile tells adomap which work item types, states and links to use.

- **Detect process** reads them from the server.
- **Load preset** starts from a bundled preset.
- Review the result, edit it and save.

When a new version adds an optional field to the profile (0.5 added **Activated date**), a refresh fills it in from the server if the server has the field, saves the profile and says so once. A field you set is never changed, and a field you empty is not filled again.

Settings and the profile can be changed later from the toolbar.

## Personal access token

Create the token in the web portal of your server, under your user settings. Give it these scopes:

- **Work Items (Read)**: the only scope the app needs. It never needs write scopes.

A planned project list may also need **Project and Team (Read)**. This README will say so when it ships.

## Internal CA

The app always verifies TLS. There is no option to ignore certificate errors.

Two routes work for a server behind an internal CA:

- Install the CA certificate in the operating system trust store. The app uses that store.
- Or save the CA certificate as a PEM file and set its path in **Settings**, field "CA certificate (PEM file path)" (`ca_cert_path`). The app trusts it in addition to the OS store.

## Diagnose mode

When the app does not work with a server, turn on **Diagnose mode** in **Settings**, or start the app with `--diagnose`. The app then writes a redacted trace of every request and response. See [docs/diagnose.md](docs/diagnose.md).

## AI assistants (MCP)

`adomap-mcp` lets an AI assistant (Claude Code, Codex, VS Code, Cursor and others) read adomap's views of a project, read-only. To add it to your client, see [docs/mcp.md](docs/mcp.md#setup).

## Goals

- Works with any self-hosted Azure DevOps Server, including custom processes (custom work item types and states).
- Everything server-specific is a setting: URL and virtual directory, collection, project, `api-version`, work item type mapping, link types, private CA certificate.
- Read-only. The token lives in the system keyring, never in a file.
- Auth: personal access token first; Windows integrated (NTLM/Kerberos) later, experimental.

## Architecture

See [docs/architecture.md](docs/architecture.md) for the hexagonal backend/frontend layout, security boundaries and process discovery flow.

## Install

Download a package from the Releases page of this repository.

| Platform | File |
|---|---|
| Windows | `adomap-windows-x64-setup.exe` (installer, no admin rights needed) or `-portable.zip` (no install). `arm64` for ARM PCs. |
| Linux | `adomap-linux-x64.deb`, `.rpm` or `.AppImage`. `arm64` for ARM. Needs glibc 2.39 or later. |
| macOS | `adomap-macos-universal.dmg` |

Check the download before you run it. This proves it was built by the release workflow of this repository:

```sh
gh attestation verify <file> -R <owner>/adomap \
  --signer-workflow <owner>/adomap/.github/workflows/release.yml \
  --source-ref refs/heads/main
```

First launch:

- Windows may show "Windows protected your PC". Choose "More info", then "Run anyway".
- macOS blocks the app because it is not notarized. Open System Settings -> Privacy & Security and choose "Open Anyway", or run `xattr -dr com.apple.quarantine /Applications/adomap.app`.

Releases are described in [docs/release.md](docs/release.md).

## Develop

Requires Rust, Node 22 and npm, and on Linux `webkit2gtk-4.1`.

```sh
npm install
npm run dev        # run the app
npm test           # vitest, then cargo test
npm run lint && npm run typecheck
npm run bindings   # regenerate src/api/generated after changing a Rust DTO
```

Contributing: see [CONTRIBUTING.md](CONTRIBUTING.md).
Security: see [SECURITY.md](SECURITY.md).

## Never commit real data

Exports from a real server contain names, hostnames and internal text. `*.csv` is git-ignored. Test fixtures must be synthetic.

## Licence

GPL-3.0-or-later, see `LICENSE`.
