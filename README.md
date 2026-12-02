# adomap

A read-only desktop app (Tauri 2: Rust backend, TypeScript page) that shows the work items of a **self-hosted Azure DevOps Server** project as an interactive map: epics and features as columns, grouped by iteration, with dependency waves when `Dependency` links exist.

**Status: early release.** The Azure DevOps adapter (process detection and fetch), the settings and profile dialogs and the views (map, table, roadmap, waves, rollup, blockers, attention, sprint) are implemented. Personal access token authentication has been verified against a real server. Windows integrated authentication (NTLM/Kerberos) is not implemented yet.

## Goals

- Works with any self-hosted Azure DevOps Server, including custom processes (custom work item types and states).
- Everything server-specific is a setting: URL and virtual directory, collection, project, `api-version`, work item type mapping, link types, private CA certificate.
- Read-only. The token lives in the system keyring, never in a file.
- Auth: personal access token first; Windows integrated (NTLM/Kerberos) later, experimental.

## Layout

- `src/`: the page (TypeScript, no framework, built by Vite; `index.html` and `public/` are at the root). Types in `src/api/generated/` are generated from Rust.
- `src-tauri/`: Rust. `domain/` (pure) <- `services/` (use cases and ports) <- `infra/` (Azure DevOps, keyring, files) and `commands/` (thin Tauri handles).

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

## Never commit real data

Exports from a real server contain names, hostnames and internal text. `*.csv` is git-ignored. Test fixtures must be synthetic.

## Licence

GPL-3.0-or-later, see `LICENSE`.
