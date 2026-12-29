# AGENTS.md

Rules for contributors and coding assistants. Claude Code 2.1.277+ reads this file directly when neither `CLAUDE.md` nor `CLAUDE.local.md` is present (older versions load nothing). Do not add `CLAUDE.md`, as it hides `AGENTS.md` from Claude Code. If you use a personal `CLAUDE.local.md`, add a line with `@AGENTS.md` so Claude Code still loads these rules.

## Stack

Tauri 2 desktop app. Rust in a Cargo workspace: `crates/adomap-core` (OS-free, shared), `crates/adomap-app` (native, no Tauri: use cases and adapters), `crates/adomap-cli` (the `adomap-cli` console program, no Tauri), `crates/adomap-wasm` (web extension bridge), `src-tauri/` (the desktop app). TypeScript page in `src/` on React 19 and Fluent UI v9 (`@fluentui/react-components`, `@fluentui/react-icons`), one React root per page under `StrictMode`, built with Vite. The MCP chart images render the same components with `react-dom/server`. Reads work items from a self-hosted Azure DevOps Server over REST. Read-only.

## Map

- `crates/adomap-core/`: OS-free Rust (native and `wasm32-unknown-unknown`) shared by the desktop app and web extension. `src/domain/`: pure types and rules, no I/O (`adomap-app` and `src-tauri` re-export it as `crate::domain`); `presets/` data is compiled by `src/presets.rs`. `src/azure_devops/`: `Transport` trait, REST logic (`wire`, `fetch`, `discovery`) and `request.rs` (URLs, read-only allowlist, `api-version` probe, status mapping, redaction).
- `crates/adomap-app/`: native code without Tauri, shared by the desktop app and `adomap-cli` (never depends on `tauri`; re-exports `adomap-core`'s domain as `crate::domain`). `src/services/`: use cases and ports (traits). `src/infra/`: adapters (`azure_devops/` with native `http.rs`, `auth/`, `file_store.rs`, `secret_store.rs`) implementing ports.
- `crates/adomap-cli/`: `adomap-cli` console program (`docs/cli.md`) over `adomap-app`. Releases bundle it next to the app (`src-tauri/tauri.adomap-cli.conf.json`, `scripts/release/build-cli.sh`).
- `crates/adomap-wasm/`: WebAssembly bridge for the web extension (`adomap-core` over the browser `fetch` API).
- `src-tauri/`: desktop app. `src/lib.rs`: Tauri builder and composition root; re-exports `adomap-app`'s `domain`, `services` and `infra`. `src/commands/`: thin Tauri handles, no logic.
- `src/`: `api/client.ts` (host-neutral `Client` interface), `api/commands.ts` (Tauri implementation, imported by `main.ts` only), `api/generated/` (TypeScript types generated from Rust; never edit by hand), `{domain,state,views,styles}/` (page layers; each knows only layers below it), including `src/views/app/` (root, providers, store hooks, outlet for dialogs opened from code), `src/views/shared/ui.tsx` (shared primitives), `src/styles/fluent.css` (our CSS variables mapped onto Fluent tokens).
- `tools/scenario/`: synthetic project read by both the mock and VM seed. `tools/mock/`: mock server crate (dev and test only). `tools/vm/`: VM scripts. `docs/`: documentation.

## Commands

- All checks: `scripts/ci-checks.sh`. After changing a Rust type that crosses IPC: `npm run bindings`, then commit the generated files.
- Rust only (root Cargo workspace: `crates/adomap-core`, `crates/adomap-app`, `crates/adomap-cli`, `crates/adomap-wasm`, `src-tauri`, `tools/mock`): `cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace`.
- Page only: `npm run lint && npm run typecheck && npm run test:ui`. `adomap-cli` alone (no Tauri, GTK or WebKitGTK): `cargo build -p adomap-cli` (`--release` for an optimized build).
- Release (maintainer only): `gh workflow run release.yml --ref main -f bump=patch|minor|major` (or `-f bump=exact -f version=X.Y.Z`; dry run on any branch: `-f dry_run=true`, artifacts kept 7 days). On failure: re-run the failed job; if `release` failed after creating the tag, delete the GitHub release and tag first; re-run a failed `publish-marketplace` or `publish-npm` alone. GitHub Release ships the signed `.vsix`; Marketplace gets the unsigned `.vsix` (it rejects the signed one). `scripts/check-version.sh` checks version files; `scripts/bump-version.sh` sets them.

## Always

- Keep the app read-only. Every Azure DevOps REST transport may send `GET` and `OPTIONS` under the collection (covering `adomap-cli`'s `GET` of shared web extension profile documents in extension data), and `POST` only to WIQL and `workitemsbatch`. Keep that allowlist in one place (`check_allowed` in `crates/adomap-core/src/azure_devops/request.rs`) and tested.
- The web extension may save and delete its own settings documents through the Extension SDK data manager (outside any `Transport`; `check_allowed` does not change). These are the only writes the app makes. The desktop app never writes, and nothing touches work items.
- Never hard-code a work item type, state, field or link name. Take them from the profile (discovered or configured). Presets are data files. Exception: the server's own bookkeeping names used by the history feed (`System.AuthorizedDate`, `System.IsDeleted`, the `$Removed` area) are constants in `feed.rs`.
- Keep layers one-way: `commands` -> `services` -> `domain`; `infra` implements ports. Adapters never import each other.
- Verify TLS. Trust the OS store plus an optional PEM file. There is no "ignore errors" option.
- Test with synthetic fixtures only. Say in the report what was not run or not verified, especially anything needing a real server.
- Traces, logs and exports record facts that are safe by construction. They do not classify, interpret or diagnose. The reader of the file does the diagnosis.
- Front end: controls are Fluent components chosen for the job; charts and boards are our own SVG, coloured only through theme variables. Override Fluent with props first, then a two-class selector or `makeStyles`; never `!important`, never a `className` on a `FluentProvider` (Fluent copies it onto every portal). The personal access token never enters React state, props, context or a Fluent `Input` (it is a native password input read through a ref). The `react-hooks` lint rules are enforced and lint warnings fail. Chart changes keep the MCP PNGs byte-identical unless intended.
- Settle performance, caching, "is it worth it" and "can the server do this" by measuring: state first which result decides it, then use past CI runs, a benchmark or the test server. Differences a person will not notice (a few seconds in CI) do not justify code.

## Writing

- Write code, comments, docs and commit messages in English. No em dashes in UI text, docs, comments or commit messages. `AGENTS.md` stays at or under 90 lines. Comments explain why, only when it adds value: business rules, workarounds and quirks, warnings and constraints, intent of dense regex or maths. No narration, no API docs without a doc generator, no commented-out code.
- Antigravity writes all documentation, code comments and on-screen (UI) text. Claude does not write them: Claude gives Antigravity the decisions and facts, the wording is Antigravity's, and Claude reviews the result against the code. Antigravity reviews Claude's code changes; Claude reviews Antigravity's text.

## Ask first

- A new dependency (Rust or npm).
- A change to `build.rs` `COMMANDS`, `capabilities/`, the CSP in `tauri.conf.json` (allows inline styles for Fluent; scripts stay strict), or `.github/workflows/`.
- A change to the `Settings` or `Profile` shape, or to a ts-rs exported type.
- Anything on authentication, token storage, TLS or certificates.
- A change needing more than about three PRs, or changing what is saved: start with a written plan covering the model, what happens to existing data, the PRs in order, and open decisions with options, pros, cons and a recommendation. Get maintainer approval before building.

## Never

- Log or print a token, a password, an `Authorization` header, or a URL with credentials.
- Write the token to a file, the cache or the page. In the desktop app it is saved only in the keyring; on macOS the app holds it in memory while it runs. The web extension never stores its token.
- Commit real data: exports, `*.csv`, hostnames, user names or text from a real server, `.env`; or mention a real company, server or person in code, docs, fixtures or commits.
- Add a request that changes server data, other than the extension's own settings writes above.
- Add tests nobody asked for.

## Git

- Commit and push only when the maintainer asks. One English Conventional Commits line. No attribution trailer.
- One commit per PR. PRs are stacked: each PR's base is the previous PR's branch. The maintainer merges stacks bottom-up by rebase. An agent never merges.
- A logic PR aims for about 400 changed lines and one concept. Go up to about 800 only with a reason in the description (a piece that cannot land half-done). Tests that belong to the code stay in the same PR.
- Mechanical changes (codemods, renames, deletions, generated files, lockfiles) go in their own PRs, labeled with the command or script that made them. They may be larger. Pure deletions barely count toward size.
- Security-sensitive changes (tokens, CSP, auth) get small PRs of their own. Any change to how tokens or credentials are handled, stored or removed from output gets a `security-reviewer` review before its PR is marked ready.
- `docs/PLAN.md` is local only (git-excluded). Do not commit it or copy it into tracked files.

## Done means

- `scripts/ci-checks.sh` passes (paste the tail of its output). Check changes by running them, not only reading them, against the mock server when it exists. Report plainly what failed and what was not verified.

## Parallel work

- Each worker owns a set of files and edits nothing else; report if a change is needed elsewhere. Each worker uses its own git worktree and branch from the current branch; do not commit unless asked. Regenerate `src/api/generated/` once after merging; never hand-merge it.
- Only `architect` edits shared files: `crates/adomap-core/src/domain/`, `crates/adomap-core/src/azure_devops/{transport,request}.rs`, `crates/adomap-app/src/services/ports.rs`, `src-tauri/src/commands/`, `lib.rs` (of every crate), `build.rs`, `capabilities/`, `Cargo.toml`, `package.json`, `src/api/`, `tools/scenario/`.

## Working with agents

Shared AI instructions live in `.agents/` (rules in `.agents/rules/`, skills in `.agents/skills/`); edit text there, never in the pointers. `.claude/` holds only what Claude Code needs: agent definitions (`.claude/agents/`) and pointers to the shared rule and skill. Before briefing a worker or Antigravity, read `.agents/skills/briefing-agents/SKILL.md` (handing work to another agent, correcting it and reporting; Claude agents can load it by name, but on Windows Git may check out the link as a text file, so the `.agents/` path always works). Model names in agent files are aliases: change them to what your plan offers. Do not override agent models without maintainer approval; escalate one level after two failures on the same task. Fable is not used by default; ask the maintainer.

| Agent | Model | Use for |
|---|---|---|
| `researcher` | haiku | Search the repo. |
| `library-researcher` | sonnet | Libraries, protocols, endpoints. Sources and unconfirmed points. |
| `implementer` | sonnet | One routine task. |
| `senior-implementer` | opus | Discovery, inference, integration, unverified server behaviour. |
| `security-implementer` | opus | Authentication, TLS, token storage, request allowlist. |
| `architect` | opus | Contract and shared files. |
| `reviewer` / `security-reviewer` | sonnet / opus | Review a branch by running it. |
| `coordinator` | sonnet | Split tasks and assign workers. Writes no code. |
