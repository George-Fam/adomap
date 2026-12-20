# adomap-mcp

How to connect an AI assistant to adomap using the `adomap-mcp` Model Context Protocol (MCP) server.

`adomap-mcp` is a read-only [MCP](https://modelcontextprotocol.io) server over stdio. It lets AI assistants query adomap's computed views: project summary, rollup, dependency waves, blockers, attention rules, dependency chains, sprint review, pace charts, and search. Answers are compact JSON with ids, titles, types, states, and computed numbers, never raw work item payloads.

## Requirements

- Node.js 20 or later.
- The adomap desktop app, set up with a project (connection, token, and profile). `adomap-mcp` reads data through `adomap-cli` ([cli.md](cli.md)), which ships with the app.
- A package version that matches the app's snapshot format. The latest package works with the current app. If your app is older, `adomap-mcp` stops with an error naming the version to use.

## Setup

Add the server to your MCP client under the name `adomap`. The examples below run the latest package. If your app is older, replace `adomap-mcp` with `adomap-mcp@<version>` as shown in the error message.

### Claude Code

```sh
claude mcp add --transport stdio --scope user adomap -- npx -y adomap-mcp
```

`--scope user` makes it available in every project. `local` (the default) limits it to the current project for you only. `project` shares it through `.mcp.json`.

### Codex

```sh
codex mcp add adomap -- npx -y adomap-mcp
```

Or add this to `~/.codex/config.toml` (`.codex/config.toml` for one trusted project):

```toml
[mcp_servers.adomap]
command = "npx"
args = ["-y", "adomap-mcp"]
```

### VS Code (GitHub Copilot)

From a Bash shell, add it to your user profile:

```sh
code --add-mcp '{"name":"adomap","type":"stdio","command":"npx","args":["-y","adomap-mcp"]}'
```

Or add it to one workspace in `.vscode/mcp.json`:

```json
{ "servers": { "adomap": { "type": "stdio", "command": "npx", "args": ["-y", "adomap-mcp"] } } }
```

### Cursor

Add this to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project):

```json
{ "mcpServers": { "adomap": { "type": "stdio", "command": "npx", "args": ["-y", "adomap-mcp"] } } }
```

### With add-mcp

[add-mcp](https://github.com/neondatabase/add-mcp) is a third-party tool from Neon, not part of adomap. It writes the server entry for each client you list with `-a`. Use `-g` for your user configuration instead of the current project.

```sh
npx add-mcp adomap-mcp -n adomap -a claude-code -a codex -a vscode -a cursor -g
```

### Where adomap-cli is

`adomap-mcp` looks for `adomap-cli` in this order:

1. `ADOMAP_BIN`: the full path to `adomap-cli`. If set to something that is not a file, the tool fails without trying other locations.
2. `PATH`.
3. Default desktop installer locations (see the table in [cli.md](cli.md)).

The Windows portable zip is not found automatically; set `ADOMAP_BIN`. The Linux AppImage is not supported because it keeps `adomap-cli` inside the image.

To set `ADOMAP_BIN` (replace `/opt/adomap/adomap-cli` with your path; on Windows, double each `\` in JSON and TOML):

| Client | How |
|---|---|
| Claude Code | `claude mcp add --env ADOMAP_BIN=/opt/adomap/adomap-cli --transport stdio --scope user adomap -- npx -y adomap-mcp` (keep an option between `--env` and `adomap`) |
| Codex | `codex mcp add adomap --env ADOMAP_BIN=/opt/adomap/adomap-cli -- npx -y adomap-mcp`, or add `[mcp_servers.adomap.env]` with `ADOMAP_BIN = "/opt/adomap/adomap-cli"` in `config.toml` |
| VS Code, Cursor | Add `"env": { "ADOMAP_BIN": "/opt/adomap/adomap-cli" }` to the server entry |
| add-mcp | Pass `--env ADOMAP_BIN=/opt/adomap/adomap-cli` |

## Data

Each tool call runs `adomap-cli snapshot`. Without `refresh`, it reads the desktop app's cache with no network request and no keyring access. With `refresh: true`, `adomap-cli` fetches fresh data using the app's settings, token, and TLS configuration through the same read-only allowlist.

A cached read times out after 120 seconds, and a `refresh: true` call times out after 300 seconds. For very large projects, refresh in the desktop app (which has no time limit) and then call tools without `refresh`.

`adomap-cli` never modifies the app's cache:

- A project never refreshed in the app has no cache. Call with `refresh: true`, or refresh it in the app first.
- After `refresh: true`, the server keeps that snapshot in memory for the project and reuses it while the app's cache is older. It is never written to disk and is discarded when the server stops.

The pace tools that need history (`get_sprint_burndown`, `get_cumulative_flow`, `get_forecast`) also run `adomap-cli history` for the snapshot's project id. Past instants in the app's cache come from disk. Missing instants and "now" are fetched read-only from the server, so these tools need the token and server access even without `refresh`. History calls time out after 300 seconds and are not kept between calls.

Every answer includes `project`, `fetched_at`, `refreshed`, `as_of` (the reference date for "late", "stale", and "current sprint"), and `levels` (the group and card levels used).

## Tools

Every tool accepts these optional arguments:

| Argument | Meaning |
|---|---|
| `project` | Project name (any case) or id, as tracked in the app. Default: the project the app currently shows. |
| `refresh` | Fetch fresh data instead of reading the app's cache. Default: `false`. |
| `card_level` | Level name for cards (for example `Stories`). Dependencies, waves, readiness, and sprints are computed between cards. Default: the second visible level of the profile. |
| `group_level` | Level name for groups. Default: the first visible level, or the visible level above `card_level` when only `card_level` is given. Must not be below `card_level`. |

The server does not read the levels you picked in the app toolbar, so pass `card_level` if you want another level. When the card level has no story points and another level does, the points-based pace tools (`get_sprint_burndown`, `get_cumulative_flow`, `get_velocity`, `get_forecast`) return a `note` naming the level to pass.

List outputs are capped by `limit` (with a per-tool default). Totals and `more` counts always cover all items.

The pace tools compute the same numbers as the Sprint view's Pace panel, with no filters applied. `sprint` takes a sprint name or iteration path (default: the current sprint, or the last started). Each pace tool includes a plain-English `summary`. When a chart has no data (such as no points field, no dates, or too few finished sprints), it returns a `note` instead of numbers.

The pace tools (`get_sprint_burndown` through `get_critical_path`) also accept these image arguments:

| Argument | Meaning |
|---|---|
| `image` | Also return the chart as a PNG image after the JSON. Default: `false`. |
| `theme` | `light` (default) or `dark`. |
| `width` | Image width in pixels. Default: `900`, clamped to `480`–`1600`. Height follows the chart. |

Each image shows the Pace panel's chart with a title, project, sprint, as-of date, legend, plot, and notes (without tooltips or tables). `get_cycle_time` has no chart in the app, so its image is a summary card built for MCP.

| Tool | Arguments | What it returns |
|---|---|---|
| `get_project_summary` | | Profile, level progress, card totals (done, in progress, points, ready), blocked, late, card links and cycles, current sprint, forecast, and fetch warnings |
| `get_rollup` | `id`, `include_done`, `limit` | Per group: done/total, points, blocked, open external dependencies, late, sprint span, and forecast. With `id`: that item and each direct child |
| `get_waves` | `cap_unit` (`none`, `cards`, `points`), `cap_limit`, `include_done`, `include_unlinked`, `max_waves`, `limit` | Open cards per wave (wave 1 can start now), ready cards, cycles, and cards behind a cycle. With a limit, `ready_in_wave` shows deferred cards |
| `get_blockers` | `limit` | Blocked items with age, reason, and downstream work held up; open external dependencies and waiting cards; open cards waiting on open predecessors |
| `get_attention` | `stale_days` (default 14), `rules`, `limit` | Hits for each attention rule, or `off` when the profile lacks the needed data |
| `get_dependency_chain` | `id` (required), `limit` | Parent lineage, item-level links, rolled-up card, wave, and direct and transitive predecessors and successors |
| `get_sprint_review` | `sprint`, `limit` | Committed, done, done late, in progress, blocked, not started, and removed counts and points, per group, items, finished sprint velocity, and planned work versus recent average |
| `get_sprint_burndown` | `sprint`, `days_mode` (`all`, `working`), `overlays` (`usual`, `scope`, `per_day`; image only) | Daily open points (ready, in progress, blocked or waiting) against the ideal line, non-working days, and daily events. Also returns `usual` (median and range of recent sprints), `scope` (added, removed, and re-estimated points and cards), and `per_day` (completed and added points). `overlays` picks extra layers for the image only (none by default) |
| `get_cumulative_flow` | `sprint`, `days_mode` (`all`, `working`) | Daily points by state category (completed, resolved, in progress, not started), `total`, `work_in_progress`, non-working days, and work-in-progress trend |
| `get_velocity` | `sprint`, `last` (default 8) | Points or items done in each finished sprint, the running sprint so far, and the average of the last 3 finished sprints before `sprint`. For the whole project with its teams, as the chart: `all_teams` (every team's points on the default team's sprints, `by_team` per sprint) first, then `teams` (each team on its own sprints) |
| `get_forecast` | `sprint`, `item` | Remaining backlog points at recent sprint starts and now, sampled velocities, `runs`, `seed` (one per team, from its name, so a team's dates agree between its own scope and the whole project; per team in `teams` for the whole project), `done_50` and `done_85` sprints and dates, and median with 15%–85% forecast range. With `item` (an epic or feature id): the same for that item's open cards with points, plus `item`, `item_label`, `item_state` and `notes` (velocity caveat, item already done, little left). The velocity is the team's whole velocity, so competing work makes the dates earliest-realistic; an item spanning teams is not flagged. The image is titled for the item |
| `get_cycle_time` | `sprint`, `limit` | Finished items of the last 6 sprints with cycle time (activated to closed), 85th percentile and median (requires at least 5 finished items), `trend` against the prior 6 sprints, and `outliers` over 1.5x the 85th percentile |
| `get_critical_path` | `sprint` | Longest open dependency chain in the sprint by points, item estimates (median cycle time or pace), days left, `verdict` (`on-track`, `at-risk`, `late`), and reason |
| `search_items` | `query`, `type`, `state`, `open_only`, `limit` | Work items matching `query` in title or id, filtered by type, state, or open status |
| `get_item` | `id` (required) | Item fields, parent, children, dependency links, rolled-up card, wave, and readiness |
| `export_table` | `query`, `status`, `ready_only`, `priority`, `bom` | The Table view as CSV text (RFC 4180, CRLF) instead of JSON: same columns and order as the view, filtered as asked. Nothing is written to a file |

Example response (`get_blockers` with `card_level: "Stories"`, `limit: 1`, synthetic data, shortened):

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
| `adomap-cli: <message> [<code>].` | Check the `adomap-cli` error code in [cli.md](cli.md#errors). If there is no cached data, call again with `refresh: true`. |
| `adomap-cli printed snapshot format N ...` | Your desktop app and `adomap-mcp` versions do not match. Use the package version named in the message. |
| `adomap-cli refused its arguments` | Same version mismatch (for pace tools, an app too old for `adomap-cli history`). |
| `adomap-cli did not finish within N s` | Refresh the project in the desktop app, then call without `refresh`. |
| `No sprint named ...`, `no level named ...`, `Work item N is not in the data ...` | Pick one of the valid names listed in the message. |
| `Input validation error: ...` | Fix the argument type, range, missing `id`, or unknown argument name. |

## Security

- Read-only. The server runs only `adomap-cli` (`snapshot` with `--project=<name>` and optional `--refresh`, and `history` with `--project=<id>`, `--instants=<instants>`, and `--iteration=<path>`). It writes no files and opens no network connections itself. Every tool sets `readOnlyHint`.
- No credential reaches Node. The token, keyring, TLS, and Windows sign-in stay in `adomap-cli`, which never prints a token, `Authorization` header, or URL with credentials.
- Chart images render in memory inside the server process. No file is written and no browser is launched.
- `stdout` carries only the MCP protocol. `stderr` is used only for unexpected internal errors.

## Building and testing

The package has its own `package.json` and lock file in `mcp/`. Vite, Vitest, TypeScript, ESLint, and Prettier come from the repository root.

```sh
npm ci && npm ci --prefix mcp
npm run --prefix mcp check    # lint, typecheck, tests, and bundle in mcp/dist/
```

`mcp/dist/adomap-mcp.js` is a single ES module with no runtime dependencies. It bundles the MCP SDK, [linkedom](https://github.com/WebReflection/linkedom), and [`@resvg/resvg-wasm`](https://github.com/yisibl/resvg-js). Beside it live `resvg.wasm` (WebAssembly, so one package works on Linux, macOS, and Windows), `LICENSE`, and `THIRD_PARTY_LICENSES.txt` (with MPL-2.0 text for `@resvg/resvg-wasm` from `mcp/licenses/`). `licenses/resvg-wasm-crates.txt` lists the Rust crates compiled into `resvg.wasm`; regenerate it with `mcp/licenses/resvg-wasm-crates.py` when `@resvg/resvg-wasm` changes version. `fonts/` holds Noto Sans (regular and bold, Latin subset) and `OFL.txt`.

In `mcp/src/render.ts`, linkedom provides `document` during each chart render, with a fixed width so no `ResizeObserver` is needed. Because resvg ignores CSS custom properties, the app's stylesheets (`src/styles/chart.css`, `burndown.css`, `sprint.css`) and theme colours from `src/styles/index.css` are inlined onto the SVG before rendering with Noto Sans. To test against the mock server, build `adomap-cli` (`cargo build -p adomap-cli`), point `ADOMAP_BIN` at it as in [cli.md](cli.md), and run `node mcp/dist/adomap-mcp.js` from an MCP client.

The package shares the app's version. `scripts/check-version.sh` checks `mcp/package.json` and `mcp/package-lock.json`, and `scripts/bump-version.sh` updates them. The release workflow publishes it to npm ([release.md](release.md#npm)).

## Not verified

- Client setup commands: written from each client's documentation, not tested in every client.
- macOS and Windows: default `adomap-cli` locations and spawning `adomap-cli.exe` from a per-user install. Tested on Linux only.
- A real Azure DevOps Server: tested against the mock server only.
- Chart images on macOS and Windows: verified on Linux only (resvg runs as WebAssembly, the same on each OS).
