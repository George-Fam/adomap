# adomap-mcp

`adomap-mcp` is a read-only [Model Context Protocol](https://modelcontextprotocol.io) server on stdio. An AI assistant can use it to ask for adomap's computed views of a project: summary, rollup, dependency waves, blockers, attention rules, dependency chains, sprint review, the pace charts (burndown, cumulative flow, velocity, forecast, cycle time, critical path), search. Answers are compact JSON: ids, titles, types, states and the computed facts, never the raw work item payload.

It is the npm package `adomap-mcp`. The source is in `mcp/`. The analysis is the page's own TypeScript, bundled as it is: `src/domain/` (`mapModel.ts`, `workspace.ts`, `sprints.ts`, `sprintReview.ts`, and `pace/`, the calculations of the Pace panel's charts) and the view models (`views/rollup/model.ts`, `views/waves/schedule.ts`, `views/blockers/model.ts`, `views/attention/model.ts`). The answers match the desktop app's views for the same data and levels.

## Requirements

- Node.js 20 or later.
- The adomap desktop app, set up with a project: connection, token, profile. The package reads its data through `adomap-cli` ([cli.md](cli.md)), which ships with the app.
- A package version that knows the app's snapshot format. The latest does for the current app; `adomap-cli` prints a format number, and a package that does not know it refuses with an error naming the version to use.

## Setup

Add the server to your MCP client under the name `adomap`. The examples run the latest package. If your app is older, the server stops with an error naming the package version to use: then write `adomap-mcp@<version>` instead.

### Claude Code

```sh
claude mcp add --transport stdio --scope user adomap -- npx -y adomap-mcp
```

`--scope user` makes it available in every project. `local` (the default) keeps it to the current project, for you only; `project` shares it through the project's `.mcp.json`.

### Codex

```sh
codex mcp add adomap -- npx -y adomap-mcp
```

Or in `~/.codex/config.toml` (`.codex/config.toml` for one trusted project):

```toml
[mcp_servers.adomap]
command = "npx"
args = ["-y", "adomap-mcp"]
```

### VS Code (GitHub Copilot)

From a Bash shell, into the user profile:

```sh
code --add-mcp '{"name":"adomap","type":"stdio","command":"npx","args":["-y","adomap-mcp"]}'
```

Or for one workspace, in `.vscode/mcp.json`:

```json
{ "servers": { "adomap": { "type": "stdio", "command": "npx", "args": ["-y", "adomap-mcp"] } } }
```

### Cursor

In `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project):

```json
{ "mcpServers": { "adomap": { "type": "stdio", "command": "npx", "args": ["-y", "adomap-mcp"] } } }
```

### With add-mcp

[add-mcp](https://github.com/neondatabase/add-mcp) is a third-party tool from Neon, not part of adomap. It writes the entry into the configuration of each client named with `-a`: for the current project, or for the user with `-g`.

```sh
npx add-mcp adomap-mcp -n adomap -a claude-code -a codex -a vscode -a cursor -g
```

### Where adomap-cli is

The package finds `adomap-cli` in this order:

1. `ADOMAP_BIN`: the full path of `adomap-cli`. If it is set but is not a file, the tool fails; nothing else is tried.
2. `PATH`.
3. Where the installers put it: `%LOCALAPPDATA%\adomap\adomap-cli.exe` (Windows, per-user install), `/Applications/adomap.app/Contents/MacOS/adomap-cli` (macOS), `/usr/bin/adomap-cli` (Linux `.deb` and `.rpm`).

The AppImage and the Windows portable zip are not found on their own: set `ADOMAP_BIN`. The AppImage keeps `adomap-cli` inside the image, so it cannot be used.

To set `ADOMAP_BIN` (here `/opt/adomap/adomap-cli`; on Windows, the full path of `adomap-cli.exe`, with each `\` doubled in JSON and TOML):

| Client | How |
|---|---|
| Claude Code | `claude mcp add --env ADOMAP_BIN=/opt/adomap/adomap-cli --transport stdio --scope user adomap -- npx -y adomap-mcp` (keep an option between `--env` and the name) |
| Codex | `codex mcp add adomap --env ADOMAP_BIN=/opt/adomap/adomap-cli -- npx -y adomap-mcp`, or in `config.toml` a `[mcp_servers.adomap.env]` table with `ADOMAP_BIN = "/opt/adomap/adomap-cli"` |
| VS Code, Cursor | `"env": { "ADOMAP_BIN": "/opt/adomap/adomap-cli" }` in the server's entry |
| add-mcp | `--env ADOMAP_BIN=/opt/adomap/adomap-cli` |

## Data

Every tool call runs `adomap-cli snapshot`. Without `refresh`, that prints the data the app fetched last (its cache): no request, no keyring access. With `refresh: true`, `adomap-cli` fetches fresh data from the server with the app's settings, token and TLS settings, through the same read-only allowlist.

A call waits at most 120 seconds for a cached read and 300 seconds with `refresh: true`, then stops `adomap-cli` and fails. For a project too large to refresh in that time, refresh it in the app (no time limit there) and call without `refresh`.

`adomap-cli` never writes the app's cache. So:

- A project the app has never refreshed has no cached data: call with `refresh: true`, or refresh it in the app.
- After `refresh: true`, the server keeps that snapshot in memory for the project (as named in `project`) and answers later calls with it while the app's cache is older. It is never written to disk and is gone when the client stops the server.

The pace tools that need history (`get_sprint_burndown`, `get_cumulative_flow`, `get_forecast`) also run `adomap-cli history` for the project of that snapshot (by its id), with the instants the app's chart asks for. Past instants the app has cached come from its cache; the others, always "now", are fetched from the server (read-only), so these tools need the token and the server even without `refresh`. A call waits at most 300 seconds for it. The history is not kept between calls.

Each answer starts with `project`, `fetched_at` (when the data was fetched), `refreshed` (whether this call fetched it), `as_of` (the reference date for "late", "stale" and "current sprint": the fetch time, or the newest change in the data if that is later, as in the app) and `levels` (the group and card levels used).

## Tools

Every tool takes these optional arguments:

| Argument | Meaning |
|---|---|
| `project` | Project name (any case) or id, as tracked in the app. Default: the project the app shows. |
| `refresh` | Fetch fresh data instead of reading the app's cache. |
| `card_level` | Level name of the cards, e.g. `Stories`. Dependencies, waves, readiness and sprints are computed between cards. Default: the second visible level of the profile, as the app shows first. |
| `group_level` | Level name of the groups. Default: the first visible level; with `card_level` alone, the visible level above it. A level below the card level is refused. |

The app remembers the levels picked in its toolbar; the package does not see that choice, so pass `card_level` to match it. The pace tools count the card level, as the Pace panel does: when its items have no story points and another level's do, the points tools (`get_sprint_burndown`, `get_cumulative_flow`, `get_velocity`, `get_forecast`) answer a `note` naming the level to pass instead.

Lists are capped by `limit` (default per tool); counts and `more` always cover everything.

The pace tools compute what the Sprint view's Pace panel draws, with the same code (`src/domain/pace/`) and no filter: every card counts. `sprint` is a name or iteration path (default: the current sprint, else the last started). Each pace tool answers with a one-line `summary` in plain English; when its chart would show a note instead (no points field, no dates, too few finished sprints), the answer has that `note` and no numbers.

The pace tools also take:

| Argument | Meaning |
|---|---|
| `image` | Also return the chart as a PNG image (an MCP `image` content item, after the JSON). Default false. |
| `theme` | `light` (default) or `dark`: the app's two palettes. |
| `width` | Width of the image in px, default 900, clamped to 480 to 1600. The height follows the chart. |

The image is the Pace panel's own chart, drawn by the same code with the same data, without the tooltips and the table: a title, the project, sprint and as-of date, the legend, the plot, and the chart's notes (the forecast's sentence, the critical path's verdict). `get_cycle_time` has no chart in the app: its image is a summary card drawn for the MCP server only.

| Tool | Arguments | Answers |
|---|---|---|
| `get_project_summary` | | Profile, levels with progress, cards (done, in progress, points, ready), blocked, late, card links and cycles, current sprint, forecast, fetch warnings |
| `get_rollup` | `id`, `include_done`, `limit` | Per group: done/total, points, blocked, open external dependencies, late, sprint span, forecast. With `id`: that item and each direct child |
| `get_waves` | `cap_unit` (`none`, `cards`, `points`), `cap_limit`, `include_done`, `include_unlinked`, `max_waves`, `limit` | Open cards per wave (wave 1 can start now), ready cards, cycles, cards behind a cycle; with a limit, `ready_in_wave` for cards it deferred |
| `get_blockers` | `limit` | Blocked items with age, reason and how much open work they hold up; open external dependencies with the cards waiting on them; open cards waiting on open predecessors |
| `get_attention` | `stale_days` (default 14), `rules`, `limit` | Each attention rule with its hits, or `off` when the profile lacks the data |
| `get_dependency_chain` | `id` (required), `limit` | Lineage (parents up to the top), item-level links, the card it rolls up to, wave, direct and transitive predecessors and successors |
| `get_sprint_review` | `sprint` (name or path), `limit` | Committed, done, done late, in progress, blocked, not started, removed (count and points), per group, the items, velocity of finished sprints, planned against the recent average |
| `get_sprint_burndown` | `sprint`, `days_mode` (`all`, `working`), `overlays` (a list of `usual`, `scope`, `per_day`; the image only) | Per day: ready, in progress and blocked-or-waiting points, remaining, the ideal line, `non_working` days (or, with `working`, `non_working_after` folded into the day before), `so_far` for the working day still running, `reached: false` for days to come, the ids completed, added or newly blocked or waiting. Also `usual` (the median and range of the last finished sprints at each point, in points, and the status against the usual pace, or a `note`), `scope` (per point: the sprint's `total`, the points `added`, `removed` and `reestimated` since the point before, with the `added_items`, `removed_items` and `reestimated_items` cards) and `per_day` (points `completed` and `added` each day). The JSON always has all of them; `overlays` only chooses what the image draws besides the layers, the ideal line and the non-working days (none by default, as in the app) |
| `get_cumulative_flow` | `sprint`, `days_mode` (`all`, `working`) | Per day, as the burndown's days: points completed, resolved, in progress and not started (removed items left out), `total`, `work_in_progress` (in progress plus resolved), `non_working` / `non_working_after`, `so_far`, `reached: false`; the summary gives the work in progress trend and its peak |
| `get_velocity` | `sprint`, `last` (default 8) | Points (or items) done in each of the last finished sprints, the running sprint so far, the average of the last 3 finished before `sprint` |
| `get_forecast` | `sprint` | Remaining points of the whole backlog at each of the last 8 sprint starts and now, the velocities drawn from, `runs` and `seed`, `done_50` and `done_85` (sprint, last day, whether extrapolated), the median and 15% to 85% range after each forecast sprint |
| `get_cycle_time` | `sprint`, `limit` | Time to finish: `unit` (`days`, or `working days` with a team calendar), finished items of the last 6 sprints with their cycle time (activated to closed), the 85th percentile and median (null below 5 finished items); `trend`: the 85th percentile against the 6 sprints before (`same` within 20% or a day, else `faster` or `slower`; null without 5 finished items on both sides); `outliers`: items over 1.5 times the 85th percentile. The image is a summary card (the app shows no cycle time view) |
| `get_critical_path` | `sprint` | The longest open dependency chain of the sprint (most points) with each item's estimate, the estimate's basis (median cycle time, else pace), days left, `verdict` (`on-track`, `at-risk`, `late`) and its reason |
| `search_items` | `query`, `type`, `state`, `open_only`, `limit` | Items whose title holds `query` or whose id matches |
| `get_item` | `id` (required) | The item's fields, parent, children, links, card, wave, readiness |

Example (`get_blockers` with `card_level: "Stories"`, `limit: 1`, synthetic data, shortened):

```json
{
  "project": { "id": "00000000-0000-4000-8000-000000000001", "name": "Atlas" },
  "fetched_at": "2026-12-19T03:43:51.000Z", "refreshed": false, "as_of": "2026-02-25T10:00:00.000Z",
  "levels": { "group": "Features", "card": "Stories" },
  "summary": "4 blocked · 2 open external dependencies · oldest 22 days",
  "blocked": { "items": [{ "id": 31, "title": "Handle bounced confirmation emails", "type": "User Story",
    "state": "Blocked", "age_days": 22, "reason": "Mail relay change request pending",
    "parent": "Email confirmation", "holds_up": 0 }], "more": 3 },
  "external_dependencies": { "open": [{ "id": 33, "title": "Warehouse service account", "waiting": [{ "id": 24 }],
    "affects": 2 }], "more_open": 1, "closed": 1 },
  "waiting_on_predecessors": { "items": [{ "id": 22, "open_predecessors": [{ "id": 21 }] }], "more": 1 }
}
```

## Errors

A failed call returns an MCP tool error with one message:

| Message | What to do |
|---|---|
| `adomap-cli not found (looked in ...)` | Install the desktop app, or set `ADOMAP_BIN`. |
| `ADOMAP_BIN is "...", which is not a file` | Fix or unset `ADOMAP_BIN`. |
| `adomap-cli: <message> [<code>].` | The error `adomap-cli` reported, with its code ([cli.md](cli.md#errors)). For no cached data, it adds: call again with `refresh: true`. |
| `adomap-cli printed snapshot format N ...` | The app and the package are different versions. Use the package version it names. |
| `adomap-cli refused its arguments` | Same cause: an app too old or too new for this package (for the pace tools: an app without `adomap-cli history`). |
| `adomap-cli did not finish within N s` | With `refresh: true`: refresh the project in the app, then call without `refresh`. |
| `No sprint named ...`, `no level named ...`, `Work item N is not in the data ...` | The message lists the valid names. |
| `Input validation error: ...` | An argument of the wrong type or range, a missing `id`, or an unknown argument. Checked before `adomap-cli` runs. |

## Security

- Read-only. The only program the server starts is `adomap-cli`: `snapshot`, with `--project=<name>` (one argument, so a name starting with `-` works) and `--refresh`; and for the pace tools `history`, with `--project=<id>`, `--instants=<instants>` and `--iteration=<path>`. It writes no file and opens no network connection itself. Every tool is marked `readOnlyHint`.
- No credential reaches Node. The token, the keyring, TLS and Windows sign-in stay in `adomap-cli`, which never prints a token, an `Authorization` header or a URL with credentials, on stdout or stderr. The server passes on `adomap-cli`'s one-line error.
- Images are drawn in the server's process, in memory: no file is written, no browser or other program started.
- stdout carries only the MCP protocol. The server writes to stderr only for an unexpected internal error.

## Building and testing

The package has its own `package.json` and lock file in `mcp/`; Vite, Vitest, TypeScript, ESLint and Prettier come from the repository root.

```sh
npm ci && npm ci --prefix mcp
npm run --prefix mcp check    # lint, typecheck, tests, then the bundle in mcp/dist/
```

`mcp/dist/adomap-mcp.js` is one ES module with no runtime dependencies: the MCP SDK, [linkedom](https://github.com/WebReflection/linkedom) and [`@resvg/resvg-wasm`](https://github.com/yisibl/resvg-js) are bundled. Next to it: `resvg.wasm` (resvg in WebAssembly, so no native binary and the same package on Linux, macOS and Windows), `LICENSE` and `THIRD_PARTY_LICENSES.txt`, the licences of the bundled packages (the MPL-2.0 text for `@resvg/resvg-wasm`, which ships without one, comes from `mcp/licenses/`). `licenses/resvg-wasm-crates.txt`, also in the package, lists the Rust crates compiled into `resvg.wasm` with their licences: `mcp/licenses/resvg-wasm-crates.py` writes it from resvg-js's `Cargo.toml` at the release tag, with each crate at the version the wasm names in its own panic paths, else the newest compatible one published before the npm release (resvg-js keeps no `Cargo.lock`). Run it again when `@resvg/resvg-wasm` changes version. Beside `dist/`, `fonts/` holds the images' only font, Noto Sans (regular and bold, cut down to Latin characters), with its licence, `OFL.txt`.

How an image is drawn (`mcp/src/render.ts`): linkedom provides `document` while the chart's `render` runs (set for that call only, then restored; one render at a time). The chart gets a fixed width instead of its container's (`PaceContext.headless`, `mountChart`'s `width`), so no `ResizeObserver` is needed. resvg reads no CSS custom property, so the app's sheets (`src/styles/chart.css`, `burndown.css`, `sprint.css`, bundled as text) are applied to the SVG as style attributes, with the theme's colours read from `src/styles/index.css`; then resvg renders it with Noto Sans as its only font. To try it against the mock server, point `ADOMAP_BIN` at a built `adomap-cli` (`cargo build -p adomap-cli`) set up as in [cli.md](cli.md), and run `node mcp/dist/adomap-mcp.js` from an MCP client.

The package's version is the app's: `scripts/check-version.sh` checks `mcp/package.json` and `mcp/package-lock.json`, `scripts/bump-version.sh` sets them. The release workflow publishes it to npm ([release.md](release.md#npm)).

## Not verified

- The client setup above: written from each client's documentation, not run in each client.
- macOS and Windows: the default locations above, and Node starting `adomap-cli.exe` from a per-user install. Tested on Linux only.
- A real Azure DevOps Server: tested against the mock server only.
- The images on macOS and Windows: drawn and looked at on Linux only (resvg runs as WebAssembly, the same on each system).
