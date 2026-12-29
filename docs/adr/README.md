# Architecture Decision Records

Short records of architectural decisions that shape adomap. Each ADR records the current decision only, not a history story. Earlier options belong under "Alternatives considered".

## Index

- [0001: React 19 and Fluent UI v9 for the page](0001-react-and-fluent-ui.md)
- [0002: Allow inline styles in the desktop CSP](0002-inline-styles-in-the-desktop-csp.md)
- [0003: Read-only, with one tested request allowlist](0003-read-only-with-one-request-allowlist.md)
- [0004: One OS-free Rust core for desktop, CLI, and web extension](0004-os-free-rust-core.md)
- [0005: Extension settings documents are the only writes](0005-extension-settings-are-the-only-writes.md)
- [0006: Forecasts per team](0006-forecasts-per-team.md)
- [0007: Metadata-only diagnose trace](0007-metadata-only-diagnose-trace.md)
- [0008: Stacked pull requests of reviewable size](0008-stacked-pull-requests-of-reviewable-size.md)
- [0009: Antigravity writes, Claude reviews](0009-antigravity-writes-claude-reviews.md)
- [0010: Restricted Kerberos SPN override](0010-kerberos-spn-override.md)
- [0011: One profile per process, with its starting point](0011-one-profile-per-process.md)

## How to add an ADR

1. Pick the next 4-digit number and create `docs/adr/NNNN-short-slug.md`.
2. Copy the template below and keep each section short and factual.
3. Add the new file to the index above.

## Template

```markdown
# NNNN: <decision>

Status: Accepted
Date: YYYY-MM-DD

## Context

Why this decision is needed.

## Decision

What we do now.

## Alternatives considered

- Option A: one line on why not.
- Option B: one line on why not.

## Consequences

- Good: ...
- Bad: ...
```
