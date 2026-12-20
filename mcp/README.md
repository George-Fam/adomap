# adomap-mcp

A read-only [Model Context Protocol](https://modelcontextprotocol.io) server for adomap, the desktop map of a self-hosted Azure DevOps Server project. It lets an AI assistant ask for adomap's computed views of a project: rollup, dependency waves, blockers, attention rules, dependency chains, sprint review, the pace charts (burndown, velocity, forecast, cycle time, critical path), search.

It never writes anything and never sees a credential. It gets its data from `adomap-cli`, which ships with the adomap desktop app and keeps the token, TLS and sign-in to itself.

## Requirements

- Node.js 20 or later.
- The adomap desktop app, the same version as this package, set up with a project (connection, token, profile). Refresh the project once in the app, or pass `refresh: true`.

## Setup

Add it to your MCP client. Pin the version: replace `X.Y.Z` with the version of your adomap app.

```json
{ "command": "npx", "args": ["-y", "adomap-mcp@X.Y.Z"] }
```

A package of another version may not read what that app's `adomap-cli` prints; it then says so.

`adomap-mcp` looks for `adomap-cli` in `ADOMAP_BIN` (the full path), then on `PATH`, then where the installers put it:

| System | Location |
|---|---|
| Windows | `%LOCALAPPDATA%\adomap\adomap-cli.exe` |
| macOS | `/Applications/adomap.app/Contents/MacOS/adomap-cli` |
| Linux (`.deb`, `.rpm`) | `/usr/bin/adomap-cli` |

The AppImage is not supported: it keeps `adomap-cli` inside the image. Use a `.deb` or `.rpm`. Set `ADOMAP_BIN` for the Windows portable zip or a custom location.

## Tools

Every tool takes an optional `project` (name or id, default: the project the app shows) and `refresh` (fetch fresh data instead of reading the app's cache).

| Tool | Answers |
|---|---|
| `get_project_summary` | Levels with progress, card totals, ready, blocked, late, cycles, current sprint, forecast |
| `get_rollup` | Progress per group, or per child of one `id` |
| `get_waves` | Dependency waves, ready cards, cycles, optional per-wave limit |
| `get_blockers` | Blocked items and what they hold up, external dependencies, cards waiting on predecessors |
| `get_attention` | The attention rules (stale, carry-over, missing estimate...) |
| `get_dependency_chain` | Upstream, downstream and parent lineage of an `id` |
| `get_sprint_review` | Committed vs done per sprint, by group, velocity |
| `get_sprint_burndown` | Open points per day by status, against the ideal line; `usual` (the usual sprint's band and status), `scope` (total and changes per point) and `per_day` (completed and added). `overlays` (`usual`, `scope`, `per_day`) picks what the image draws besides the essentials, none by default |
| `get_cumulative_flow` | Points per state category per day (completed, resolved, in progress, not started), `total`, `work_in_progress` and its trend; `days_mode` as the burndown's |
| `get_velocity` | Points done per finished sprint, running sprint, average of the last 3 |
| `get_forecast` | Backlog burndown and the sprints by which it is 50% and 85% likely done |
| `get_cycle_time` | Time to finish: cycle time of finished items, 85th percentile and median, trend, outliers |
| `get_critical_path` | Longest open dependency chain of a sprint against the days left |

The pace tools (`get_sprint_burndown` to `get_critical_path`) also return the app's chart as a PNG image with `image: true` (`theme`: `light` or `dark`, `width` in px).
| `search_items`, `get_item` | Find items, read one |

Documentation: `docs/mcp.md` in the adomap repository. Licence: GPL-3.0-or-later; the bundled packages' licences are in `dist/THIRD_PARTY_LICENSES.txt`, the font's (Noto Sans, SIL Open Font License 1.1) in `fonts/OFL.txt`, those of the Rust crates compiled into `dist/resvg.wasm` in `licenses/resvg-wasm-crates.txt`.
