# Architecture

System layers, request flow, host targets, storage, and security boundaries of adomap.

![Architecture diagram](images/architecture.svg)

## Layers

The Rust backend is a Cargo workspace with inward dependencies: `commands -> services -> domain`, and `infra` implements the traits in `services/ports.rs`. Adapters never import each other.

| Crate | Role |
|---|---|
| `crates/adomap-core/` | OS-free Rust shared by desktop, CLI, and web extension (native and `wasm32-unknown-unknown`). Holds `domain/`, bundled `presets/`, and `azure_devops/` (`Transport` trait, `request.rs`, `wire.rs`, `fetch.rs`, `history.rs`, `discovery.rs`, `process.rs`). |
| `crates/adomap-app/` | Native use cases (`services/`) and adapters (`infra/`: `reqwest` HTTP transport, PAT/Entra/Negotiate auth, OS keyring, file store). Never depends on `tauri`. |
| `crates/adomap-cli/` | Headless console program over `adomap-app`, without Tauri, GTK, or WebKitGTK. Bundled next to the desktop app. |
| `crates/adomap-wasm/` | WebAssembly bridge (`wasm-bindgen --target web`) running `adomap-core` over browser `fetch`. |
| `src-tauri/` | Desktop app composition root (`lib.rs`) and thin Tauri command handles (`commands/`). |

The frontend (`src/`) runs on React 19 and Fluent UI v9 for controls, with custom SVG and layout for charts and boards coloured through theme variables mapped onto Fluent tokens (`src/styles/fluent.css`), and knows only layers below it: `views -> state / domain -> api`. Views, the detail panel, and dialogs load on demand; the remembered view loads first, and the others load in idle time. The desktop app uses Fluent's stock theme with the system UI font first. The web extension uses Fluent tokens mapped to the Azure DevOps host theme (`src/views/shared/theme.ts`, its only theme), except that Rollup rows keep the lighter row background of Fluent's stock theme.

- `api/`: host-neutral `Client` interface (`client.ts`), Tauri `invoke` adapter (`commands.ts`), and `ts-rs` types in `api/generated/` (never edited by hand).
- `domain/`: pure projections, pace calculations, and filters.
- `state/`: observable `store.ts` and UI preferences (`mapPrefs.ts`).
- `views/`: shared shell (`desktop` or `extension` mode), dialogs, detail panel, and 7 `ContentView` views.
- `views/report/`: the PDF report, also used by `adomap-mcp report`. `data.ts` collects every text and number from the views' own functions, `withoutPeople` removes names from that data, and `definition.ts` lays out the pages for `pdfmake`. The charts are the page's components as SVG (`views/shared/chart/still.ts`, also used for the MCP images). The dialog, the fonts and `pdfmake` load only when somebody opens the export. The fonts (Noto Sans, SIL Open Font License 1.1) are inside the script, because the desktop content policy blocks fetching files.

## Request flow

Every host sends Azure DevOps REST requests through `adomap-core`'s `azure_devops/request.rs` over its `Transport`:

1. **Allowlist (`check_allowed`):** every request passes through `AllowedRequest::new`. Only `GET` and `OPTIONS` under `{server}/{collection}/` are allowed, plus `POST` to WIQL and `workitemsbatch`. Redirects are never followed.
2. **Versioning and throttling:** `execute` probes `api-version` downward (`7.1`, `7.0`, `6.0`, `5.0`) once per transport, honors `Retry-After` on `429`/`503`, serializes requests when the server signals throttling, and redacts errors.
3. **Fetch (`fetch.rs`, `linked.rs`):** reads one project (whole project or a named team). Named teams fetch team area paths, team sprints, the iteration tree of the project (only for the dates of sprints of other teams), parent items outside the team's areas as context, and team working days and days off; missing or refused team settings fall back to project scope with a snapshot warning. Afterwards, `linked.rs` sends one `WorkItemLinks` query for the project's open dependency links; only those involving types hidden in the profile or on no level (mostly tasks) lead to more loading, keeping only items whose parents reach a loaded item (skipped if the profile has no dependency link types or no such item types; a refused query becomes a snapshot warning). They are stored in `snapshot.items`, recognised by type alone (`src/domain/linkItems.ts`), and used only to judge links, never drawn or counted.
4. **History (`history.rs`, `feed.rs`, `shared_read.rs`):** serves up to 60 UTC instants per request, plus outside predecessors as context. Reads the project's work item revisions and links reporting feeds in full once, shares that read across concurrent calls, and rebuilds each instant locally using `System.AuthorizedDate` (the save time that `ASOF` follows); items that moved between projects (and outside predecessors) are looked up one by one. Falls back to per-day WIQL `ASOF` and `workitemsbatch` `asOf` when a custom WIQL filter is set, few missing days are requested, or a feed is refused or too long.
5. **Discovery (`detect_profile`):** runs on demand via a fallback chain (Backlog API -> Categories -> Parent-link inference -> Preset) and is never auto-saved. A detected profile also holds its starting point: the process as it was read ([ADR 0011](adr/0011-one-profile-per-process.md)). Unset new optional fields (`NEW_FIELDS` in `domain/profile_rules.rs`) are best-effort filled unless listed in `declined_fields`: the desktop app fills and saves its local profile on refresh, while the web extension fills them in memory once per page load and writes them only when someone saves in **Profile**.

## Host targets

| Host | How it runs | Auth and transport |
|---|---|---|
| Desktop app | `src-tauri` + `adomap-app` + `src/` | 19 IPC commands (`src-tauri/build.rs`, `capabilities/default.json`). Native `reqwest` transport with PAT, Entra ID, or Negotiate (SSPI/GSSAPI). Tokens are saved in the keyring and, on macOS, held in process memory while the app runs (`has_token: bool` only over IPC). |
| Web extension | `src/ext/boot.ts` + `adomap-wasm` + shared shell | Same `Client` interface over browser `fetch` and the Extension SDK token. Same-origin on Server; on Services, Marketplace CDN may send CORS requests only to `dev.azure.com` or `<org>.visualstudio.com` (no cookies, no redirects). |
| `adomap-cli` | `crates/adomap-cli` + `adomap-app` | Same native transport and allowlist as the desktop app. Reads desktop data or runs standalone with `--server` and `--collection`. |
| `adomap-mcp` | Node stdio server in `mcp/` | Spawns `adomap-cli` (`snapshot`, `history`) and bundles `src/domain/` and view models so answers match the app. Holds no credentials. |

## Where data is stored

- **Desktop and CLI:** app data directory (`io.github.adomap`) holds atomic `0700`/`0600` JSON files: `settings.json`, `legacy-keyring.json`, `profiles/<id>.json`, and `cache/<project id>.json` (which also caches past history instants older than 1 hour) and `cache/<project id>-mark.json`. PAT and Entra ID refresh tokens are saved in the OS keyring only. On macOS, the desktop app also holds the saved sign-in in its process memory while it runs. It drops the copy when you save, clear, or replace the sign-in or change the connection. A login or logout through `adomap-cli` invalidates it before the next request. Saving a new token yourself (including a renewed token for the same account), forgetting it, changing the sign-in type, or signing in with Entra ID clears the saved work item caches so the next load is fresh. The automatic save of a renewed Entra token does not. `cache/<project id>-mark.json` holds the last readings of **What changed**, one per team, at most 10: the same fields as in the web extension below, with the team name of each reading, and once per file the server URL, the collection and the `sign_in` number. It is deleted with the caches, also by `adomap-cli login` and `logout`, and when the project is removed. Use the `adomap-cli` of the same version as the app: `login` and `logout` of version 0.8.0 and older do not delete saved data. A new Kerberos ticket (`kinit`) for another person deletes nothing either. A team or profile change keeps it. The app saves a reading only while the cache is from the same sign-in and the same fetch as the data on screen. A broken file counts as no reading.
- **Web extension:** shared profiles are saved in Azure DevOps extension data through the Extension SDK data manager (outside `Transport`, the only write adomap makes). The last snapshot (up to 5 keys, background refresh when older than 15 minutes) and past history snapshots (up to 240 entries, also held in memory for the page load) are cached in the browser's IndexedDB (`src/ext/snapshotCache.ts`, no tokens). Entries are separated per signed-in account when the host provides a user id, and entries from older versions are dropped. The copy of the last reading (**What changed** on the Overview) has its own IndexedDB database (`src/ext/markStorage.ts`). It holds the number, type, state, points, sprint path, blocked flag and forecast team of each item, the name, path and dates of each sprint, the reading time, the age of the data and the 50% forecast date of that time. Sprint paths start with the project name. The copy has no item titles, no user names and no token. There is one copy per account, project and team, at most 20 in total, and the oldest goes first. Another account never sees a copy, but signing in with another account does not delete it. Clearing the site data in the browser deletes all copies. A copy that cannot be read is dropped. Without a user id from the host, nothing is saved.

### Sign-in held on macOS

macOS **Allow** covers one keychain read. Only the macOS desktop app holds a saved sign-in to avoid repeated prompts. Windows, Linux, `adomap-cli`, the MCP server and the web extension keep no such copy.

Sign-in or connection changes drop it; CLI login or logout invalidates it before the next request. Only authentication errors from a full refresh or process detection count as a personal access token refusal. Automatic refreshes keep using that copy. Your next **Refresh**, **Try again** or settings save drops it; the next request rereads the keychain.

Microsoft's refusal of an Entra refresh token deletes the matching keychain entry, then drops the copy. A newer token is protected. See `held_sign_in.rs` and `app_service.rs` for refusal tracking and cleanup checks.

### One Entra renewal at a time

Inside one process, requests of one connection that need a new access token share one renewal (`Renewal` in `infra/auth/entra/mod.rs`). The first asks Microsoft; the others wait and use its result. A failure is shared only with the requests that waited for it with the same refresh token. A different refresh token, such as after a new sign-in, gets a renewal of its own, after the one under way. A network error or timeout (30 seconds at most) ends the renewal without counting as a refusal, and a later request tries again. If the renewing request is cancelled, the next one takes over. A request can therefore wait for more than one renewal, each at most 30 seconds. The lock is free before the renewed token is saved, but on Windows and Linux the requests can still wait until that save is done. `adomap-cli`, the MCP server and the app are separate processes, so each renews for itself.

### Renewed Entra sign-in on Windows and Linux

The desktop app saves a renewed refresh token at the renewal, not at the end of the request, so a later refusal of the older token, in the same or an overlapping request, leaves the newer entry. If the refused request ends before the renewal is saved, the entry is still deleted and the person signs in again. The save compares the keyring entry with the last token the request knows to be saved (after a failed save, not the one the renewal came from) and checks the sign-in marker before and after writing. `adomap-cli` shares the marker but no lock with the app. If its login or logout falls exactly around the write, the app deletes the entry (its own or, in one order, the new one from `adomap-cli`) and the person signs in again. The marker covers all connections, so a login or logout for another connection has the same effect. Rarely, a login or logout at that moment can leave the old sign-in saved.

## Hard rules

- **Read-only:** never mutate work items or server data. Keep `check_allowed` in one place (`crates/adomap-core/src/azure_devops/request.rs`) and tested. The web extension's own settings documents are the only writes.
- **No hard-coded process names:** work item types, states, fields, and link names come from the profile. Presets are data files.
- **Strict TLS:** always verify TLS against the OS trust store plus an optional PEM file. Never add an ignore-errors option.
- **No secret leaks:** never log, print, cache, or send to the page a token, password, `Authorization` header, or URL with credentials. See [SECURITY.md](../SECURITY.md).
