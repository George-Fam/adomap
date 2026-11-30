# adomap

A read-only desktop app (Tauri 2: Rust backend, TypeScript page) that shows the work items of a **self-hosted Azure DevOps Server** project as an interactive map: epics and features as columns, grouped by iteration, with dependency waves when `Dependency` links exist.

**Status: scaffold.** The app starts and stores settings and a token, but the Azure DevOps adapter, the map and the settings dialog are not implemented yet. Nothing here has been tested against a real server.

## Goals

- Works with any self-hosted Azure DevOps Server, including custom processes (custom work item types and states).
- Everything server-specific is a setting: URL and virtual directory, collection, project, `api-version`, work item type mapping, link types, private CA certificate.
- Read-only. The token lives in the system keyring, never in a file.
- Auth: personal access token first; Windows integrated (NTLM/Kerberos) later, experimental.

## Layout

- `src/`: the page (TypeScript, no framework, built by Vite; `index.html` and `public/` are at the root). Types in `src/api/generated/` are generated from Rust.
- `src-tauri/`: Rust. `domain/` (pure) <- `services/` (use cases and ports) <- `infra/` (Azure DevOps, keyring, files) and `commands/` (thin Tauri handles).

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
