# 0003: Read-only, with one tested request allowlist

Status: Accepted
Date: 2026-12-21

## Context

adomap reads work items and project metadata from Azure DevOps Server and Services. Users grant it a personal access token, Entra ID token, or browser session token that often carries write permissions. A bug in any host must never modify server data.

## Decision

Every Azure DevOps REST transport may send `GET` and `OPTIONS` only under `{server}/{collection}/`, and `POST` only to `{project}/_apis/wit/wiql` and `{project}/_apis/wit/workitemsbatch`. This covers `adomap-cli` reading shared web extension profiles from extension data.

The allowlist lives in one place (`check_allowed` in `crates/adomap-core/src/azure_devops/request.rs`) and is covered by unit tests. Transports send only an `AllowedRequest`, which can be built only through `AllowedRequest::new` after `check_allowed` checks the final URL (with `api-version`), scheme, host, port, and path safety. Transports never follow HTTP redirects, so a `3xx` response cannot move a request outside the allowlist.

## Alternatives considered

- Per-host allowlists in native and browser transports: two copies drift over time.
- Trusting callers to issue only read requests: one bug or bad URL is enough to cause a write.

## Consequences

- Good: every host (desktop app, CLI, web extension) shares one enforced, tested read-only boundary.
- Bad: any legitimate new `POST` query endpoint requires updating `check_allowed`, `PostEndpoint`, and their tests.
