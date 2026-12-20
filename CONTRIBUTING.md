# Contributing

How to set up, build, test, and contribute to adomap.

adomap is a read-only Tauri 2 app. The Rust workspace is at the repository root (`crates/`, `src-tauri/`), and the TypeScript page is in `src/`. Read [AGENTS.md](AGENTS.md) before you start.

## Setup

Install:

- Rust (stable, 1.88 or later).
- Node 22 and npm.
- On Linux, `webkit2gtk-4.1` and the other Tauri libraries. `scripts/install-linux-deps.sh` lists the Ubuntu packages (`libwebkit2gtk-4.1-dev`, `libayatana-appindicator3-dev`, `librsvg2-dev`, `libsecret-1-dev`).

Then run:

```sh
npm install
npm run dev        # run the app
npm test           # vitest, then cargo test
npm run lint && npm run typecheck
npm run bindings   # regenerate src/api/generated after changing a Rust DTO
```

## Checks

Run all checks (same as CI):

```sh
scripts/ci-checks.sh
```

Individual parts:

```sh
npm run lint && npm run typecheck && npm run test:ui
cargo fmt --all --check && cargo clippy --workspace --all-targets -- -D warnings && cargo test --workspace
npm run lint:unused   # knip (knip.json): unused files, exports and npm dependencies
cargo machete         # unused Cargo dependencies
npm run lint:dup      # jscpd (.jscpd.json): copy-paste gate
```

`cargo machete` needs [cargo-machete](https://github.com/bnjbvr/cargo-machete): `cargo install cargo-machete`. CI installs the pinned release binary with `scripts/install-cargo-machete.sh DIR`.

## Run against the mock server

`tools/mock` serves a synthetic project, so no real server is needed.

```sh
cargo run -p adomap-mock -- --pat test-token --port 8089
```

In another terminal, run `npm run dev`. In **Settings**, enter:

- **Server or organization URL**: `http://127.0.0.1:8089`
- **Collection**: `DefaultCollection`
- **Project**: `Atlas`
- **Allow plain HTTP**: checked
- **Token**: `test-token`

Then open **Profile** and choose **Detect process**.

For TLS, add `--tls`. The mock prints a CA certificate. Save it as a `.pem` file and set it under **CA certificate (PEM file path)** in **Settings**. Use an `https://` URL and leave **Allow plain HTTP** unchecked.

Mock options: `--tls`, `--pat TOKEN`, `--port N`, `--scenario FILE` (default `tools/scenario/scenario.json`).

Dev and test options (off by default):

- `--bearer TOKEN`: accept `Authorization: Bearer TOKEN`, as the web extension sends.
- `--cors-origin ORIGIN`: allow one exact origin (for example `http://localhost:5173`), never `*`. The extension dev page uses the Vite proxy instead.
- `--print-requests`: print the method and path of each request, nothing else.

## Web extension

The extension page is in `src/ext/` and `extension/`. The WebAssembly bridge is `crates/adomap-wasm`.

Run the dev page with a fake SDK host:

```sh
cargo run -p adomap-mock -- --bearer synthetic-token-0000-not-real --port 8095
npm run ext:dev
```

The Bearer token must match `TOKEN` in `src/ext/testing.ts`. `ext:dev` builds the wasm package (`scripts/build-vsix.sh --wasm-only`) and starts Vite with `vite.ext.config.ts`, proxying `/<collection>/[<project>/]_apis/...` to `ADOMAP_MOCK_URL` (default `http://127.0.0.1:8095`).

Run the headless end-to-end test:

```sh
npm run ext:e2e     # runs scripts/e2e-ext.sh
```

This builds the wasm bridge and mock, runs the client and fake host against the mock, builds the hub page, and checks that the fake host is not bundled. `scripts/ci-checks.sh` runs it.

Package the `.vsix`:

```sh
scripts/build-vsix.sh              # build and pack
scripts/build-vsix.sh --no-pack    # stop after Vite build (dist-ext/)
scripts/build-vsix.sh --wasm-only  # stop after wasm package (extension/pkg/)
```

The `wasm-bindgen` CLI must match the `wasm-bindgen` version in `Cargo.lock`. CI installs it with `scripts/install-wasm-bindgen.sh DIR`. Update the version and SHA-256 in that script when `Cargo.lock` changes.

## Build adomap-cli

`adomap-cli` is its own crate (`crates/adomap-cli`). It uses `crates/adomap-app`, not Tauri, so it needs no GTK or WebKitGTK:

```sh
cargo build -p adomap-cli --release    # target/release/adomap-cli
```

On Linux, it needs the krb5 headers, `libclang`, and `pkg-config` for Kerberos sign-in (`libgssapi`), which `scripts/install-linux-deps.sh` installs.

For Windows targets, `crates/adomap-cli/build.rs` embeds the app icon and version info in `adomap-cli.exe`. Cross-compiling needs a resource compiler (`llvm-rc` for `*-msvc`, or `*-w64-mingw32-windres` for `*-gnu`).

The release workflow builds `adomap-cli` with `scripts/release/build-cli.sh` and bundles it next to the app via `src-tauri/tauri.adomap-cli.conf.json` ([docs/release.md](docs/release.md)). To include it in a local package build:

```sh
scripts/release/build-cli.sh <target triple>    # e.g. x86_64-unknown-linux-gnu
npm run tauri build -- --target <target triple> --config src-tauri/tauri.adomap-cli.conf.json
```

## Architecture

See [docs/architecture.md](docs/architecture.md) for the full diagram and layer rules. Key rules:

- Dependencies go one way: `commands -> services -> domain`, with `infra` implementing `services/ports.rs`. Adapters never import each other.
- Frontend layers (`src/{api,domain,state,views}`) know only the layers below them.
- Never hard-code a work item type, state, field, or link name. Read them from the profile.

## Bindings

Types in `src/api/generated/` are generated from Rust. Do not edit them by hand. After changing a Rust type that crosses IPC, run `npm run bindings` and commit the generated files.

## Never commit real data

Use synthetic fixtures only. Never commit exports, `*.csv` (`*.csv` is git-ignored), hostnames, user names, text from a real server, or `.env`. Use `example.com` for hosts. Never log a token or store it outside the keyring.

## Commits

Use one English line in Conventional Commits style:

```text
fix(app): skip saved window size that no screen can hold
feat(ui): optional per-wave capacity limit in the Waves view
```

## Releases

Only the maintainer releases. See [docs/release.md](docs/release.md).
