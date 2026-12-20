# Architecture

adomap is a read-only Tauri 2 desktop app structured as a **hexagonal (ports and adapters)** Rust backend paired with a zero-framework layered TypeScript frontend.

![Architecture diagram](images/architecture.svg)

## Layers

### Crates

The Rust code is a Cargo workspace.

| Crate | Responsibility |
|---|---|
| `crates/adomap-core/` | OS-free code shared by the desktop app and the web extension. Builds for native and `wasm32-unknown-unknown`. Holds `domain/`, the bundled presets, and `azure_devops/` (below). |
| `crates/adomap-app/` | The native code without Tauri, shared by the desktop app and `adomap-cli`: `services/` and `infra/` (below). Never depends on `tauri`. |
| `crates/adomap-cli/` | The `adomap-cli` console program ([cli.md](cli.md)): the app's use cases and adapters from `adomap-app`, without Tauri, GTK or WebKitGTK. The release bundles it next to the app. |
| `crates/adomap-wasm/` | The web extension bridge: `adomap-core` over a browser `fetch` transport that talks to the page's own origin (or, from the Marketplace CDN page on Azure DevOps Services, to `dev.azure.com` or `<org>.visualstudio.com` only). Exports `list_presets`, `detect_profile`, `fetch_snapshot`, `fetch_history`, `fill_profile_fields`, `check_history_request` and `validate_profile`. Built with `wasm-bindgen` (`--target web`). |
| `src-tauri/` | The desktop app: the Tauri builder, the composition root (`lib.rs`) and the Tauri commands, over `adomap-app`. |

### Backend

Dependencies point inwards: `commands -> services -> domain`, and `infra` implements the traits in `services/ports.rs`. Adapters never import each other. `adomap-app` re-exports `adomap-core` as `crate::domain` and `infra::azure_devops::{transport, request, wire, fetch, discovery}`; `src-tauri` re-exports `adomap-app`'s `domain`, `services` and `infra`, so `commands` sees them as `crate::...`.

| Layer | Where | Responsibility |
|---|---|---|
| `domain/` | `crates/adomap-core/src/domain/` | Pure types and rules (`WorkItem`, `Profile`, `Settings`, `Secret`, `infer`, `AppError`). No I/O. |
| `azure_devops/` | `crates/adomap-core/src/azure_devops/` | The `Transport` trait, `request.rs` (URLs, read-only allowlist, `api-version` probe, status mapping, redaction), `wire.rs` (REST bodies), `fetch.rs` (team settings, WIQL + `workitemsbatch`), `discovery.rs` (process discovery). No I/O of its own. |
| presets | `crates/adomap-core/presets/` | Bundled JSON presets, compiled in by `presets.rs`. |
| `services/` | `crates/adomap-app/src/services/` | `AppService` use cases and port traits (`WorkItemSource`, `ProcessSource`, `Authenticator`, `AuthExchange`, `AuthFactory`, `SecretStore`, `SettingsStore`, `ProfileStore`, `CacheStore`, `PresetCatalog`). |
| `infra/` | `crates/adomap-app/src/infra/` | Native adapters: `azure_devops/http.rs` (the `Transport`: TLS, auth handshake), `auth/` (PAT Basic, and Negotiate: SSPI on Windows, GSSAPI on Linux; not supported elsewhere), `secret_store.rs` (OS keyring), `file_store.rs` (0700/0600 JSON), `presets.rs` (exposes the core presets as `PresetCatalog`). |
| `commands/` | `src-tauri/src/commands/` | Thin Tauri command handles wired in `lib.rs`. No business logic. |

### Frontend (`src/`)

Each layer knows only the layers below it: `views -> state / domain -> api`.

| Layer | Responsibility |
|---|---|
| `api/` | `client.ts`: the host-neutral `Client` interface the store takes. `commands.ts`: its Tauri `invoke` implementation. `ts-rs` types in `api/generated/` (never edited by hand). |
| `domain/` | Pure projections (`mapModel.ts`, `workspace.ts`): hierarchy grouping, rolled-up links, readiness, filters, totals. |
| `state/` | Observable `store.ts` (takes a `Client`) and persisted UI preferences (`mapPrefs.ts`). |
| `views/` | Shell (host mode `desktop` or `extension`), dialogs, workspace toolbar, detail panel, and 8 content views implementing `ContentView` (`contract.ts`) so filtering and selection never rebuild the DOM. |

### Web extension boot

`src/ext/boot.ts` starts the hub page:

1. Start loading the wasm module (`loadWasm.ts`) and, in parallel, the host handshake with the Extension SDK.
2. Create the extension client from the SDK and the bridge. It implements the same `Client` interface as the desktop.
3. Follow the host theme.
4. Mount the shared shell in `extension` mode, with the workspace and a background refresh every 5 minutes.

**Snapshot cache.** The extension keeps its last snapshot in IndexedDB (`src/ext/snapshotCache.ts`), so a new page load shows data at once. Each entry holds the snapshot, its fetch time and key metadata only, never a token or header. The key is the collection, project, team, and a hash of the profile and the project overlay; saving a profile drops the entries of that scope, and a changed team or profile is another key. At most 5 keys are kept, least recently used evicted first. On load the cached snapshot is shown with its fetch time marked "(cached)"; if it is older than 15 minutes the shell refreshes in the background (the page stays usable, and the view updates in place when the fetch lands). With no cache, or a missing, corrupt or failing IndexedDB, the page fetches as before (one console warning at most). Past history snapshots stay in memory for the page load.

A failure before the shell is up shows a redacted error in the page. The bridge sends requests to its own origin only (Azure DevOps Server serves the extension pages itself). On Azure DevOps Services the pages come from the Marketplace CDN (`https://<publisher>.gallerycdn.vsassets.io`); from there, and only there, the bridge may send CORS requests (no cookies, redirects not followed) to the organization on `https://dev.azure.com/<org>` or `https://<org>.visualstudio.com`. On Server, a page opened at another address than the server's Public URL is refused with a message naming both origins ("You opened Azure DevOps at …, but its Public URL is …"). The dev page (`extension/dev.html`) swaps the SDK for a fake host.

### MCP server (`mcp/`)

`adomap-mcp` ([mcp.md](mcp.md)) is the npm package for AI assistants. Its source is in `mcp/`. It bundles the page's own TypeScript analysis as it is: `src/domain/` (`mapModel.ts`, `workspace.ts`, `sprints.ts`, `sprintReview.ts`, and `pace/`, the calculations of the Pace panel's charts) and the view models (`views/rollup/model.ts`, `views/waves/schedule.ts`, `views/blockers/model.ts`, `views/attention/model.ts`). Its answers match the desktop app's views for the same data and levels.

## Security boundaries

- **IPC:** Only the 8 commands in `src-tauri/build.rs` and `capabilities/default.json` are exposed. The PAT stays in the OS keyring and never crosses IPC; the page receives only `has_token: bool`.
- **Read-only HTTP:** Every request passes through a single allowlist (`check_allowed` in `crates/adomap-core/src/azure_devops/request.rs`, applied by every transport): `GET` and `OPTIONS` under the collection, `POST` only to WIQL and `workitemsbatch`. TLS is always verified (OS trust store + optional PEM). See [SECURITY.md](../SECURITY.md).

## Fetching

`refresh` (`fetch.rs`, the same in every host) reads one project. The project's `team` setting decides the scope:

- **Empty: the whole project.** A WIQL query on the profile's types, `AND` the project overlay's area path and WIQL filter, then `workitemsbatch` by 200, then the project's iteration tree (`wit/classificationnodes/Iterations`) as the columns, then the working days of the project's default team (`GET {project}/_apis/work/teamsettings`, no team segment; see Calendar below). No other team request is sent. The web extension always fetches this way.
- **A named team: what that team's boards show.** The default team too, when it is chosen by name.
  1. The team's area paths: `GET {project}/{team}/_apis/work/teamsettings/teamfieldvalues`. Each value becomes `[field] UNDER 'path'` (with sub-areas) or `[field] = 'path'` (without), joined with `OR`. The field comes from the server, usually `System.AreaPath`. `UNDER` is used only when that field is the profile's area path field (see below); a team on another field gets `=` for every value.
  2. The WIQL query, with the team's area condition in place of the overlay's area path. When the overlay sets an area path, it **replaces** the team's areas (the more specific choice): they are not read, and the two are never combined. The overlay's WIQL filter always applies.
  3. The parents of the fetched items that sit outside the team's areas, by id through `workitemsbatch`, then theirs, up the profile's levels: context, as Azure DevOps boards show parents. Only parents in the same project, of a type on a level and not hidden, are kept.
  4. The team's sprints as the columns: `GET {project}/{team}/_apis/work/teamsettings/iterations`, in the server's order. An item in another iteration goes to the Unplanned column.
  5. The team's calendar: its working days, `GET {project}/{team}/_apis/work/teamsettings` (`workingDays`), then the team days off of its sprints, `GET {project}/{team}/_apis/work/teamsettings/iterations/{iteration id}/teamdaysoff`, up to 4 at once.

Fallbacks for a named team, each with a warning in the snapshot (the refresh still succeeds):

- A team settings request refused or unknown (401, 403, 404, an older server, a 5xx such as TF400497 for a team without a backlog iteration): that part uses the project scope, every area or the project's iteration tree.
- A team with no sprints selected: the project's iteration tree.
- A team with more than 500 area values, or whose condition would take the query past the 32K-character WIQL limit: no area condition.

- Working days refused: no calendar (every day counts). Team days off refused for a sprint: the days off read are kept.

### Calendar

`Snapshot.calendar` (`TeamCalendar`) holds the team's working days of the week and the team days off of its sprints (whole dates, both ends included), for the pace charts. Nothing is assumed, not even Monday to Friday: no working days from the server (refused, absent, or no known day name) is no calendar, every day counts as a working day, and the burndown says so.

- **Named team:** its working days, then the team days off of its sprints that have an id and dates, at most 26 (about a year of two-week sprints), ending 4 sprints after the current one (by `timeFrame`). The days off of older sprints are not read: their burndown shades weekends only.
- **Whole project:** the working days of the project's default team (the documented route without a team segment), and no days off: the columns are the project's iterations, not a team's sprints.
- **Requests per refresh:** 1 for the working days, plus 1 per sprint read for days off (none without working days). All are `GET`s under the collection, inside the allowlist; `check_allowed` is unchanged.
- **Unverified on a real server:** the date form of `teamdaysoff` (read as UTC midnights, date part only), and the default-team route on Azure DevOps Server.

A query that is already too long without any team condition is refused before it is sent, naming the overlay's WIQL filter.

Links: a dependency counts only when both items were fetched, parents fetched as context included. Links to items outside the fetched set are dropped, as before teams.

The overlay's area path, and the choice of `UNDER` above, use the profile's area path field. A profile from 0.3 names none: the field then comes from the built-in preset the profile was loaded from, or else the first preset that names one. The saved profile is not changed.

Changing a project's team drops its cache (`save_settings`), as changing its overlay or profile does.

### History

The pace charts read what the query matched at past instants (`history.rs`, the same in every host; types in `domain/history.rs`). The page asks for a list of UTC instants and, optionally, an iteration path (one sprint). No new endpoint: the same two `POST`s, inside the allowlist.

- **Per instant:** the refresh's WIQL query (profile types, overlay, team areas), `AND [iteration field] UNDER '<path>'` when an iteration is given, with `ASOF '<instant>'`; then `workitemsbatch` by 200 with `asOf: <instant>` and relations; then the predecessors (dependency links) of those items that the query did not return, by id with the same `asOf`, as context (never counted). Up to 4 instants are fetched at once.
- **Once per request:** the team's area paths, as they are now (team settings have no history). The parents outside the team's areas that a refresh adds are not fetched.
- **Limits:** at most 60 instants per request (`MAX_INSTANTS`, provisional until measured on a real server). Instants later than now are not fetched: the answer lists them as `future`. The WIQL length limit and the fallbacks are the refresh's; predecessors the server refuses are a warning.
- **Cache:** an instant at least an hour old (`PAST_MARGIN_SECS`) is past and never changes. The desktop keeps past snapshots in the project's cache (`cache/<project id>.json`, by iteration and instant), only while a cache for the same target exists; a refresh keeps them, and whatever drops the cache (profile, overlay, team, connection) drops them. Only the instants not held, and "now", are fetched. The web extension keeps them in memory for the page load, dropped when the profile, overlay or team changes.

Requests per instant: 1 WIQL query, plus 1 batch per 200 items, plus 1 per 200 outside predecessors (none when there are none).

## Process discovery

Work item types, states, fields and links are never hard-coded. Discovery runs on demand (`detect_profile`) and walks a fallback chain; `refresh` always uses the saved profile and never re-detects. The one change a refresh makes to a saved profile is to fill new optional fields (below).

```mermaid
%%{init: {
  "theme": "base",
  "flowchart": { "curve": "basis", "nodeSpacing": 24, "rankSpacing": 36, "padding": 14 },
  "themeVariables": {
    "fontFamily": "Inter, -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif",
    "fontSize": "13px",
    "edgeLabelBackground": "#ffffff",
    "lineColor": "#475569"
  }
}}%%
flowchart LR
  classDef start fill:#F1F5F9,stroke:#475569,stroke-width:1.5px,color:#0F172A,rx:20,ry:20
  classDef s1 fill:#EFF6FF,stroke:#2563EB,stroke-width:1.5px,color:#1E3A8A,rx:8,ry:8
  classDef s2 fill:#EEF2FF,stroke:#4F46E5,stroke-width:1.5px,color:#312E81,rx:8,ry:8
  classDef s3 fill:#FFF7ED,stroke:#EA580C,stroke-width:1.5px,color:#7C2D12,rx:8,ry:8
  classDef s4 fill:#FEF3C7,stroke:#D97706,stroke-width:1.5px,color:#78350F,rx:8,ry:8
  classDef finish fill:#ECFDF5,stroke:#059669,stroke-width:1.5px,color:#065F46,rx:8,ry:8

  Trigger(["<b>detect_profile</b><br/>(on demand)"]):::start

  subgraph Chain["Fallback Chain (each fallback appends a DetectionNote)"]
    direction LR
    B("<b>1. Backlog API</b><br/>Levels &amp; types"):::s1
    C("<b>2. Categories</b><br/>Type categories"):::s2
    I("<b>3. Infer</b><br/>Parent links"):::s3
    P("<b>4. Preset</b><br/>Closest built-in"):::s4
    B -.->|"missing"| C -.->|"missing"| I -.->|"insufficient"| P
  end

  subgraph Out["User Review (never auto-saved)"]
    direction TB
    Review("<b>Detection + Notes</b>"):::finish
    Save("<b>Edit &amp; Save Profile</b><br/>clears stale cache"):::finish
    Review --> Save
  end

  Trigger --> Chain
  Chain --> Review

  style Chain fill:#FAFAFA,stroke:#CBD5E1,stroke-width:1.5px,stroke-dasharray:4 3,color:#334155
  style Out fill:#F0FDF4,stroke:#86EFAC,stroke-width:1.5px,color:#065F46
```

### New optional fields

A profile saved before a release that added an optional field has that field unset (`activated_date`, added in 0.5, for cycle time and the age of work in progress). Each such field is listed in `NEW_FIELDS` (`domain/profile_rules.rs`), and the presets name its reference name. On a refresh, before the fetch, the desktop (`AppService::fill_profile`) and the web extension (`fill_profile_fields` in the bridge) fill it:

- Only while a new field is unset, not declined, and a preset names it. Then the project's field list is read: one `GET wit/fields`, the request detection uses, once per process for the session (desktop) or the page load (extension).
- The field takes the first reference name the presets give it that the server lists. A field already set is never changed. A field the server lacks stays unset, and nothing is saved.
- The filled profile is saved where it lives: the desktop's profile file, or the extension's own shared profile document (the allowed settings write; a newer save by someone else is not overwritten). The fetch uses it at once, and the page shows a short note once: "Profile updated: Activated date set from the server."
- Best effort: if the request or the save fails, the profile stays as it was and the refresh goes on. A profile from 0.3 still in use by the extension (not moved to the shared profiles) is left for the user to save.
- A field left empty on purpose is never filled. The profile keeps the keys of such fields in `declined_fields` (e.g. `activated_date`; absent in older profiles, read as none). The profile editor adds a key when the user empties the field and removes it when the user names one; the input then shows "Not used". A save drops repeated keys and the keys of fields now set; unknown keys are kept and ignored.

Detection fills the same fields from the same preset names when the server lists them.
