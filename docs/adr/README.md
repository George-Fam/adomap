# Architecture Decision Records

Short records of architectural decisions that shape adomap. Each ADR records the current decision only, not a history story. Earlier options belong under "Alternatives considered".

## Index

- [0001: React 19 and Fluent UI v9 for the page](0001-react-and-fluent-ui.md)
- [0002: Allow inline styles in the desktop CSP](0002-inline-styles-in-the-desktop-csp.md)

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
