# AGENTS.md

Rules for contributors and coding assistants.

## Stack

Tauri 2 desktop app. Rust backend in `src-tauri/`, TypeScript page (no framework, Vite) in `src/`. Reads work items from a self-hosted Azure DevOps Server over REST. Read-only.

## Map

- `src-tauri/src/domain/`: pure types and rules. No I/O.
- `src-tauri/src/services/`: use cases and the ports (traits) they need.
- `src-tauri/src/infra/`: adapters (`azure_devops/`, `file_store.rs`, `secret_store.rs`). Implement the ports.
- `src-tauri/src/commands/`: thin Tauri handles. No logic.
- `src/api/`: `client.ts`, the host-neutral `Client` interface; `commands.ts`, its Tauri implementation (imported by `main.ts` only). `generated/`: TypeScript types generated from Rust. Never edit by hand.
- `src/{domain,state,views,styles}/`: the page, in layers. A layer knows only the ones below it.
- `tools/scenario/`: the synthetic project both the mock and the VM seed read. `tools/mock/`: mock server crate (dev and test only). `tools/vm/`: VM scripts. `docs/`: documentation.
- `src-tauri/presets/`: preset profiles (data).

## Commands

- All checks: `scripts/ci-checks.sh`.
- Rust only (Cargo workspace at the root: `src-tauri`, `tools/mock`): `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace`.
- Page only: `npm run lint && npm run typecheck && npm run test:ui`.
- Release: the `release` workflow, run by the maintainer only. See [docs/release.md](docs/release.md). `scripts/check-version.sh` checks the version files; `scripts/bump-version.sh` sets them.
- After changing a Rust type that crosses IPC: `npm run bindings`, then commit the generated files.

## Always

- Write code, comments, docs and commit messages in English.
- Keep the app read-only. The HTTP client may send `GET`, `OPTIONS`, and `POST` only to the WIQL and `workitemsbatch` endpoints. Keep that allowlist in one place and tested.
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
- Write the token to a file, the cache or the page. It lives in the keyring only.
- Commit real data: exports, `*.csv`, hostnames, user names or text from a real server, `.env`.
- Mention a real company, server or person in code, docs, fixtures or commits.
- Add a request that changes server data.
- Add tests nobody asked for.

## Git

- Commit and push only when the maintainer asks.
- One English Conventional Commits line. No attribution trailer.
- `docs/PLAN.md` is local only (git-excluded). Do not commit it or copy it into tracked files.

## Done means

- `scripts/ci-checks.sh` passes. Paste the tail of its output.
- The change is checked by running it, not only by reading it. Against the mock server when it exists.
- The report says plainly what failed and what was not verified.

## Parallel work

- Each worker owns a set of files and edits nothing else. If a change is needed elsewhere, report it.
- Only `architect` edits shared files: `domain/`, `services/ports.rs`, `commands/`, `lib.rs`, `build.rs`, `capabilities/`, `Cargo.toml`, `package.json`, `src/api/`, `tools/scenario/`.
- Each worker uses its own git worktree and branch from the current branch. Do not commit unless asked.
- Regenerate `src/api/generated/` once, after merging. Never hand-merge it.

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

Model choices and the reasons are in [docs/agents.md](docs/agents.md). Fable is not used by default; ask the maintainer.
