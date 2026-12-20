# AGENTS.md

Rules for contributors and coding assistants.

## Stack

Tauri 2 desktop app. Rust in a Cargo workspace: `crates/adomap-core` (OS-free, shared), `crates/adomap-app` (native, no Tauri: use cases and adapters), `crates/adomap-cli` (the `adomap-cli` console program, no Tauri), `crates/adomap-wasm` (web extension bridge), `src-tauri/` (the desktop app). TypeScript page (no framework, Vite) in `src/`. Reads work items from a self-hosted Azure DevOps Server over REST. Read-only.

## Map

- `crates/adomap-core/`: the OS-free Rust shared by the desktop app and the web extension. Builds for native and `wasm32-unknown-unknown`.
  - `src/domain/`: pure types and rules. No I/O. `adomap-app` and `src-tauri` re-export it as `crate::domain`. `presets/`: preset profiles (data), compiled in by `src/presets.rs`.
  - `src/azure_devops/`: the `Transport` trait, the REST logic over it (`wire`, `fetch`, `discovery`) and `request.rs`, the rules every transport applies: URLs, the read-only allowlist, the `api-version` probe, status mapping, redaction.
- `crates/adomap-app/`: the native code without Tauri, shared by the desktop app and `adomap-cli`. Must never depend on `tauri`. Re-exports `adomap-core`'s domain as `crate::domain`.
  - `src/services/`: use cases and the ports (traits) they need.
  - `src/infra/`: adapters (`azure_devops/` with the native `http.rs` transport, `auth/`, `file_store.rs`, `secret_store.rs`). Implement the ports.
- `crates/adomap-cli/`: the `adomap-cli` console program (docs/cli.md) over `adomap-app`. The release bundles it next to the app (`src-tauri/tauri.adomap-cli.conf.json`, `scripts/release/build-cli.sh`).
- `crates/adomap-wasm/`: the WebAssembly bridge for the web extension: `adomap-core` over the browser `fetch` API.
- `src-tauri/`: the desktop app. `src/lib.rs`: the Tauri builder and the composition root; re-exports `adomap-app`'s `domain`, `services` and `infra`.
  - `src/commands/`: thin Tauri handles. No logic.
- `src/api/`: `client.ts`, the host-neutral `Client` interface; `commands.ts`, its Tauri implementation (imported by `main.ts` only). `generated/`: TypeScript types generated from Rust. Never edit by hand.
- `src/{domain,state,views,styles}/`: the page, in layers. A layer knows only the ones below it.
- `tools/scenario/`: the synthetic project both the mock and the VM seed read. `tools/mock/`: mock server crate (dev and test only). `tools/vm/`: VM scripts. `docs/`: documentation.

## Commands

- All checks: `scripts/ci-checks.sh`.
- Rust only (Cargo workspace at the root: `crates/adomap-core`, `crates/adomap-app`, `crates/adomap-cli`, `crates/adomap-wasm`, `src-tauri`, `tools/mock`): `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace`.
- Page only: `npm run lint && npm run typecheck && npm run test:ui`.
- `adomap-cli` alone, without Tauri, GTK or WebKitGTK: `cargo build -p adomap-cli` (`--release` for an optimized one).
- Release (maintainer only): `gh workflow run release.yml --ref main -f bump=patch|minor|major` (or `-f bump=exact -f version=X.Y.Z`). Dry run on any branch: `-f dry_run=true` (artifacts kept 7 days). On failure: re-run the failed job; if `release` failed after creating the tag, delete the GitHub release and tag first; re-run a failed `publish-marketplace` or `publish-npm` alone. The GitHub Release ships the signed `.vsix`; the Marketplace gets the unsigned `.vsix` (it rejects the signed one). `scripts/check-version.sh` checks the version files; `scripts/bump-version.sh` sets them.
- After changing a Rust type that crosses IPC: `npm run bindings`, then commit the generated files.

## Always

- Write code, comments, docs and commit messages in English.
- Keep the app read-only. Every Azure DevOps REST transport may send `GET` and `OPTIONS` under the collection (this covers `adomap-cli`'s `GET` of the web extension's shared profile documents in extension data), and `POST` only to the WIQL and `workitemsbatch` endpoints. Keep that allowlist in one place (`check_allowed` in `crates/adomap-core/src/azure_devops/request.rs`) and tested.
- The web extension may save and delete its own settings documents through the extension data service. These are the only writes the app makes. The desktop app never writes, and nothing touches work items. They go through the Extension SDK data manager, outside any `Transport`; `check_allowed` does not change for them.
- Never hard-code a work item type, state, field or link name. Take them from the profile (discovered or configured). Presets are data files.
- Keep layers one-way: `commands` -> `services` -> `domain`; `infra` implements ports. Adapters never import each other.
- Verify TLS. Trust the OS store, plus an optional PEM file. There is no "ignore errors" option.
- Test with synthetic fixtures only.
- Say in the report what was not run or not verified, especially anything that needs a real server.

## Ask first

- A new dependency (Rust or npm).
- A change to `build.rs` `COMMANDS`, `capabilities/`, the CSP in `tauri.conf.json`, or `.github/workflows/`.
- A change to the `Settings` or `Profile` shape, or to a ts-rs exported type.
- Anything on authentication, token storage, TLS or certificates.

## Never

- Log or print a token, a password, an `Authorization` header, or a URL with credentials.
- Write the token to a file, the cache or the page. In the desktop app it lives in the keyring only. The web extension never stores its token.
- Commit real data: exports, `*.csv`, hostnames, user names or text from a real server, `.env`.
- Mention a real company, server or person in code, docs, fixtures or commits.
- Add a request that changes server data, other than the extension's own settings writes above.
- Add tests nobody asked for.

## Git

- Commit and push only when the maintainer asks. One English Conventional Commits line. No attribution trailer.
- `docs/PLAN.md` is local only (git-excluded). Do not commit it or copy it into tracked files.

## Done means

- `scripts/ci-checks.sh` passes. Paste the tail of its output.
- The change is checked by running it, not only by reading it. Against the mock server when it exists.
- The report says plainly what failed and what was not verified.

## Parallel work

- Each worker owns a set of files and edits nothing else. If a change is needed elsewhere, report it.
- Only `architect` edits shared files: `crates/adomap-core/src/domain/`, `crates/adomap-core/src/azure_devops/{transport,request}.rs`, `crates/adomap-app/src/services/ports.rs`, `src-tauri/src/commands/`, `lib.rs` (of every crate), `build.rs`, `capabilities/`, `Cargo.toml`, `package.json`, `src/api/`, `tools/scenario/`.
- Each worker uses its own git worktree and branch from the current branch. Do not commit unless asked. Regenerate `src/api/generated/` once, after merging. Never hand-merge it.

## Working with agents

Agents are in `.claude/agents/`. `CLAUDE.md` imports this file. Model names in agent files are aliases: change them to what your plan offers.

| Agent | Model | Use for |
|---|---|---|
| `researcher` | haiku | Search the repo. |
| `library-researcher` | sonnet | Libraries, protocols, endpoints. Sources and unconfirmed points. |
| `implementer` | sonnet | One routine task. |
| `senior-implementer` | opus | Discovery, inference, integration, unverified server behaviour. |
| `security-implementer` | opus | Authentication, TLS, token storage, request allowlist. |
| `architect` | opus | Contract and shared files. |
| `reviewer` / `security-reviewer` | sonnet / opus | Review a branch by running it. |
| `docs-writer` | sonnet | `docs/`, README, this file. |
| `coordinator` | sonnet | Split tasks and assign workers. Writes no code. |

Do not override agent models without maintainer approval; escalate one level after two failures on the same task. Fable is not used by default; ask the maintainer.
