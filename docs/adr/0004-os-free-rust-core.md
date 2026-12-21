# 0004: One OS-free Rust core for desktop, CLI, and web extension

Status: Accepted
Date: 2026-12-21

## Context

adomap runs as a Tauri desktop app, a headless CLI (`adomap-cli`), and an Azure DevOps web extension (`adomap-wasm`). All three need the same domain rules, presets, request allowlist, API version probing, throttling, fetch logic, history queries, and process discovery.

## Decision

`crates/adomap-core` is OS-free Rust that builds for both native targets and `wasm32-unknown-unknown`, with no networking, file system, keyring, or async runtime dependencies. Each host supplies a `Transport` implementation plus the clock and sleep functions needed for throttling (`SendAuthenticated::now_unix_ms` and `sleep`).

`crates/adomap-app` holds native use cases (`services/`), port traits (`services/ports.rs`), and OS adapters (`infra/`: `reqwest` HTTP transport, PAT/Entra/Negotiate auth, OS keyring, file store) without depending on `tauri`. Both `src-tauri` and `crates/adomap-cli` build on `adomap-app`, while `crates/adomap-wasm` wraps `adomap-core` over browser `fetch`.

## Alternatives considered

- A TypeScript core for the web extension and Rust for desktop: two implementations of discovery, fetch, and rules would drift.
- A backend server component: adomap is meant to run locally or in the browser with no server to deploy or maintain.

## Consequences

- Good: one implementation of core rules and Azure DevOps REST logic across all hosts, and `adomap-cli` builds without Tauri, GTK, or WebKitGTK.
- Bad: `adomap-core` must stay free of OS crates and handle `Send`/`Sync` differences between native and `wasm32` (`MaybeSend`, `MaybeSync`), and the web extension ships a WebAssembly module.
