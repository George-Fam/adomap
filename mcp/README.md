# adomap-mcp

Read-only [Model Context Protocol](https://modelcontextprotocol.io) server that lets AI assistants query adomap's views of an Azure DevOps Server or Azure DevOps Services project.

`adomap-mcp` never writes to Azure DevOps and never sees your credentials. It reads data through `adomap-cli`, which ships with the adomap desktop app and keeps tokens, TLS, and sign-in to itself.

## Requirements

- Node.js 20 or later.
- The adomap desktop app set up with a project (connection, sign-in, and profile). Refresh the project once in the app, or pass `refresh: true`.

## Setup

Add `adomap-mcp` to your MCP client:

```json
{ "command": "npx", "args": ["-y", "adomap-mcp"] }
```

If your desktop app is older, the server stops with an error naming the version to use (`adomap-mcp@<version>`).

`adomap-mcp` looks for `adomap-cli` in `ADOMAP_BIN`, then on `PATH`, then in the default desktop installer locations (see [docs/cli.md](../docs/cli.md)). For the Windows portable zip or a custom path, set `ADOMAP_BIN`. The Linux AppImage is not supported because it keeps `adomap-cli` inside the image.

## Tools

Every tool accepts optional `project`, `refresh`, `card_level`, and `group_level` arguments.

| Tool | What it returns |
|---|---|
| `get_project_summary` | Profile, level progress, card totals, ready, blocked, late, cycles, current sprint, and forecast |
| `get_rollup` | Progress, blocked, open dependency, and late counts per group (with `itself_*` flags and per-team forecast with `unit` in whole-project scope), or per direct child of one `id` |
| `get_waves` | Dependency waves, ready cards, cycles, and optional per-wave limits |
| `get_blockers` | Blocked items (by state or blocked flag) with open items waiting and open work below, open external dependencies (with late status), and cards waiting on predecessors |
| `get_attention` | Ranked items to review (without `rules`), undated open item count, and attention rule hits (late, nearly done, stale, carry-over, missing estimate, and others; app snoozes are not applied) |
| `get_dependency_chain` | Upstream, downstream, and parent lineage of an `id` |
| `get_sprint_review` | Committed versus done per sprint, by group, and velocity; `unit` and `unit_reason` |
| `get_sprint_burndown` | Daily open points (or items) by status against the ideal line, usual sprint band, scope changes, and daily flow; team unit by default, optional `unit` override omits `unit_reason` |
| `get_cumulative_flow` | Daily points or items by state category, total, work in progress, and trend; `unit` and `unit_reason` |
| `get_velocity` | Points or items done per finished sprint, running sprint, and average of the last 3; `unit` and `unit_reason` overall and per team |
| `get_forecast` | Backlog or item burndown and 50% / 85% likely completion sprints and dates in points or items; `unit` and `unit_reason` overall and in `teams` |
| `get_cycle_time` | Cycle time of finished items, 85th percentile, median, trend, and outliers |
| `get_critical_path` | Longest open dependency chain against days left; `unit_reason` when estimated by pace; count uses `items` instead of `points` |
| `search_items` | Work items matching a title query, ID, type, or state |
| `get_item` | Fields, parent, children, dependency links, wave, and readiness for one item |
| `export_table` | The Table view as CSV text |

The pace tools (`get_sprint_burndown` through `get_critical_path`) also return a PNG chart image when you pass `image: true` (with optional `theme` and `width`).

## Report

`npx -y adomap-mcp report` writes a project's status report as a PDF file. `--help` lists the options, such as `--leave-out-people` and `--paper Letter`.

## More information

See [docs/mcp.md](../docs/mcp.md) for client setup snippets (Claude Code, Codex, VS Code, Cursor), tool arguments, error messages, and security details.

Licence: GPL-3.0-or-later. The licences of the bundled packages and of the report's font are in `dist/THIRD_PARTY_LICENSES.txt`, the Noto Sans font licence (SIL Open Font License 1.1) is in `fonts/OFL.txt`, and the Rust crate licences compiled into `dist/resvg.wasm` are in `licenses/resvg-wasm-crates.txt`.
