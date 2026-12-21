# 0005: Extension settings documents are the only writes

Status: Accepted
Date: 2026-12-21

## Context

In the web extension, teams sharing an Azure DevOps collection need shared process profiles, collection and process defaults, and per-project overlays. At the same time, adomap must keep its read-only guarantee for Azure DevOps work items and project data.

## Decision

The web extension may create, update, and delete its own settings and profile documents (`adomap-process-profiles`, `adomap-settings`, and `adomap-projects`) through the Azure DevOps Extension SDK data manager (`src/ext/profileStore.ts`), outside any `Transport`. Dashboard widgets open the store in read-only mode and refuse all writes and deletes.

These extension data documents are the only server writes adomap makes. The `check_allowed` REST allowlist does not change, the desktop app and CLI never write to Azure DevOps, and nothing ever modifies work items.

## Alternatives considered

- No shared settings: every user in a collection would have to detect and configure profiles alone.
- Storing settings in work items or a project wiki: writes into project data and breaks the read-only boundary.

## Consequences

- Good: shared profiles work across a collection while REST transports stay strictly read-only and work items are untouched.
- Bad: extension data uses its own concurrency handling (etags and retries) and is subject to Extension SDK document limits and permissions.
