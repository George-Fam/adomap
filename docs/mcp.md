# adomap-mcp

How to connect an AI assistant to adomap using the read-only `adomap-mcp` Model Context Protocol (MCP) server.

`adomap-mcp` runs over stdio and lets AI assistants query adomap's computed views of an Azure DevOps Server or Azure DevOps Services project: summary, rollup, dependency waves, blockers, attention rules, dependency chains, sprint review, pace charts (with optional PNG images), search, and CSV export. Answers are compact JSON, never raw work item payloads.

## Requirements

- Node.js 20 or later.
- The adomap desktop app set up with a project (connection, sign-in, and profile). `adomap-mcp` reads data through `adomap-cli` ([cli.md](cli.md)).
- A package version matching the app's snapshot format. If your app is older, `adomap-mcp` stops with an error naming the version to use.

## Setup

Add the server to your MCP client under the name `adomap`. Replace `adomap-mcp` with `adomap-mcp@<version>` if your desktop app is older.

### Claude Code

```sh
claude mcp add --transport stdio --scope user adomap -- npx -y adomap-mcp
```

`--scope user` enables it in every project. `local` (default) limits it to the current project; `project` shares it via `.mcp.json`.

### Codex

```sh
codex mcp add adomap -- npx -y adomap-mcp
```

Or add to `~/.codex/config.toml` (`.codex/config.toml` for one project):

```toml
[mcp_servers.adomap]
command = "npx"
args = ["-y", "adomap-mcp"]
```

### VS Code (GitHub Copilot)

```sh
code --add-mcp '{"name":"adomap","type":"stdio","command":"npx","args":["-y","adomap-mcp"]}'
```

Or add to `.vscode/mcp.json`:

```json
{ "servers": { "adomap": { "type": "stdio", "command": "npx", "args": ["-y", "adomap-mcp"] } } }
```

### Cursor

Add to `~/.cursor/mcp.json` (every project) or `.cursor/mcp.json` (one project):

```json
{ "mcpServers": { "adomap": { "type": "stdio", "command": "npx", "args": ["-y", "adomap-mcp"] } } }
```

### With add-mcp

[add-mcp](https://github.com/neondatabase/add-mcp) (third-party) writes the entry for each client you list with `-a`. Use `-g` for user configuration:

```sh
npx add-mcp adomap-mcp -n adomap -a claude-code -a codex -a vscode -a cursor -g
```

### Locating adomap-cli

`adomap-mcp` searches for `adomap-cli` in this order:

1. `ADOMAP_BIN` (full path; fails immediately if it is not a file).
2. `PATH`.
3. Default desktop installer locations (see [cli.md](cli.md)).

Set `ADOMAP_BIN` for the Windows portable zip or a custom path. The Linux AppImage is not supported because `adomap-cli` stays inside the image.

| Client | Setting `ADOMAP_BIN` (double `\` on Windows in JSON/TOML) |
|---|---|
| Claude Code | `claude mcp add --env ADOMAP_BIN=/opt/adomap/adomap-cli --transport stdio --scope user adomap -- npx -y adomap-mcp` |
| Codex | `codex mcp add adomap --env ADOMAP_BIN=/opt/adomap/adomap-cli -- npx -y adomap-mcp`, or `[mcp_servers.adomap.env]` in `config.toml` |
| VS Code, Cursor | Add `"env": { "ADOMAP_BIN": "/opt/adomap/adomap-cli" }` to the server entry |
| add-mcp | Pass `--env ADOMAP_BIN=/opt/adomap/adomap-cli` |

## Data and caching

Tool calls run `adomap-cli snapshot`. Without `refresh`, it reads the desktop app's cache with no network request or keyring access (120 s timeout). With `refresh: true`, it fetches fresh read-only data (300 s timeout) and keeps that snapshot in memory while the disk cache is older, dropping it when `sign_in` changes. For very large projects, refresh in the desktop app first and call tools without `refresh`.

History-based pace tools (`get_sprint_burndown`, `get_cumulative_flow`, `get_forecast`) also run `adomap-cli history` (300 s timeout), reading cached past instants from disk and fetching missing ones read-only. Every answer includes `project`, `fetched_at`, `refreshed`, `as_of`, and `levels`.

## Tools

Every tool accepts these optional arguments:

| Argument | Meaning |
|---|---|
| `project` | Project name (any case) or ID. Default: the app's active project. |
| `refresh` | Fetch fresh data instead of reading the cache. Default: `false`. |
| `card_level` | Level name for cards (for example `Stories`). Default: the second visible level of the profile. |
| `group_level` | Level name for groups. Default: the first visible level, or the visible level above `card_level`. Must not be below `card_level`. |

Pace tools use the [team unit](views.md#points-or-count). `card_level` changes neither the unit nor what is counted: only the items of one level count, the one where most items have points. `counted_level` names it, and `points_level` does in `get_project_summary`. Without points anywhere, the cards count. `get_critical_path` and `get_cycle_time` always use the cards.

Only `get_sprint_burndown` accepts a `unit` argument. Without it, the team unit applies; with it, `unit_reason` is omitted.

In points, `get_cumulative_flow` returns a `note` when no item in the selected sprint has points. `get_velocity` returns a `note` when the sprints it charts contain items but none has points. These are the last finished sprints, up to `last`, and the running sprint. Each team's sprints are checked together. Removed items do not count in either check.

`assessed_target` and `link_dates` follow [target dates and dependency risk](views.md#target-dates-and-dependency-risk), with the same facts as the side panel:

- `assessed_target`: `date`, `source` (`target date field` or `end of sprint`), `sprint` and `days_late`. Without a date, `cannot_assess` gives the reason. It is `null` for a done item without a date.
- `link_dates`: one entry per open link, with `needed_by`, `predecessor_target`, `days_after_needed_by`, `dependency_risk` and `text`. `needed_by` has `planned_item` when the date comes from open work inside the waiting item. When `days_after_needed_by` is `null`, a date is missing: this does not mean the link is on time.

List outputs are capped by `limit`, while totals and `more` counts always cover all items.

In a team scope, `get_project_summary` and `get_rollup` count only that team's items and use only their work for the forecast. Rows of other teams' parent items stay in `get_rollup`. A dependency link counts when at least one end is that team's own card. A cycle counts when it includes at least one of those cards.

Pace tools (`get_sprint_burndown` through `get_critical_path`) also accept:

| Argument | Meaning |
|---|---|
| `image` | Also return the chart as a PNG image. Default: `false`. |
| `theme` | `light` (default) or `dark`. |
| `width` | Image width in pixels. Default: `900` (clamped to `480`–`1600`). |

| Tool | Arguments | What it returns |
|---|---|---|
| `get_project_summary` | | Profile, level progress, card totals (done, in progress, points, ready), blocked, late, card links (total and open) and cycles, `current_sprint` (the default team's for a whole project), `forecast` (`method`: `"simple average"`, plus `method_note`; `left_out_items`: open items without points that the dates leave out, 0 when none; dates can differ from `get_forecast`), and fetch warnings |
| `get_rollup` | `id`, `include_done`, `limit` | Per group: done/total, points, `blocked`, `open_dependencies`, `late` (past target date, or sprint ended with no target date), sprint span, and `forecast` (`method`: `"simple average"`, plus `method_note`; per team with dates and `unit` in whole-project scope; `left_out_items`: open items without points that the dates leave out, 0 when none, even when `remaining` counts them; `at_another_team_pace`: teams without a pace of their own in the group, with `pace_of` (the team whose pace they use), `why`, and `items_without_points` and `points_counted_for_each` when such items count as an average; dates can differ from `get_forecast`). A group with no points on its open work is estimated in items, even if the team uses points or points were chosen by hand; `unit` reports this. When work is open but there is no pace to use, `forecast` is `null` and `no_forecast` says why. Group counts cover items below the group (or the group itself when empty), plus `itself_blocked`, `itself_open_dependency`, and `itself_late`. With `id`: that item and each direct child, with counts including the item itself and no `itself_*` fields |
| `get_waves` | `cap_unit` (`none`, `cards`, `points`), `cap_limit`, `include_done`, `include_unlinked`, `max_waves`, `limit` | By default, orders open work only: a link stops blocking once either linked item itself is done, wave 1 can start now without a limit, `waiting_on_in_done_cards` lists open linked items sitting inside finished cards, and cycles count only loops of open links (plus ready cards and cards behind a cycle). With `include_done`, waves follow the whole chain, including finished work, as a historical order, and cycles count every loop. With a per-wave limit, `ready_in_wave` shows deferred cards |
| `get_blockers` | `limit` | Blocked items (by blocked state or blocked flag field) with age, reason, `waiting_on_it` (open items waiting through open item links), `open_below`, and `holds_up` (`open_below` plus, for cards, open downstream cards through open card links, so it is not always `waiting_on_it` plus `open_below`); open external dependencies with `waiting_on_it`, `late` status and `assessed_target`; open cards waiting on open links (with `in_done_card` when the open item sits inside a finished card, and `link_dates`). With a team chosen, lists only that team's items. Counts and names of waiting work can include other loaded teams |
| `get_attention` | `stale_days` (default 14), `rules`, `limit` | Without `rules`: a ranked `to_review` list (each item once with all reasons, including dependency risks), `late_unknown` (open items with no target date and no dated sprint), and all rules. With `rules`: only those rules, without `to_review`. Includes `late` (overlaps `carryOver` and `lateTarget`) and `nearlyDone`; `noEstimate` skips external dependencies and cards with points below them. Rules missing profile data report `off`. App snoozes are not applied. With a team chosen, lists only that team's items. Counts and names of waiting work can include other loaded teams |
| `get_dependency_chain` | `id` (required), `limit` | Parent lineage, item-level links, rolled-up card, wave, `waiting_on` (open links still holding the card back), `link_dates`, and direct and transitive predecessors and successors (with `link_open` on each upstream and downstream card) |
| `get_sprint_review` | `sprint`, `limit` | Committed, done, done late, in progress, blocked (also includes items waiting on an open predecessor whose type is not hidden in the profile), not started, and removed counts and points, per group, items, finished sprint velocity, and planned work versus recent average (`recent_average_team` names the team, or several comma-separated teams when they share the sprint); `unit` and `unit_reason` |
| `get_sprint_burndown` | `sprint`, `days_mode` (`all`, `working`), `unit` (`points`, `count`), `overlays` (`usual`, `scope`, `per_day`; image only) | Daily open points or items in both JSON and image, with `unit` and `unit_reason`, split into ready, in progress, and blocked or waiting against the ideal line, non-working days, daily events, `usual` sprint band, `scope` changes, and `per_day` flow. In count, every item counts as 1 (with or without an estimate), `unit` is `"items"`, `start_items` and `usual` `items` fields replace points fields, scope items omit `points`, and nothing is re-estimated |
| `get_cumulative_flow` | `sprint`, `days_mode` (`all`, `working`) | Daily points or items by state category (completed, resolved, in progress, not started), `total`, `work_in_progress`, non-working days, and work-in-progress trend; `unit` and `unit_reason` |
| `get_velocity` | `sprint`, `last` (default 8) | Points or items done in each finished sprint, the running sprint so far (`also_running`: later sprints that run at the same time), and the average of the last 3 finished sprints before `sprint`. In whole-project scope, returns `all_teams` first (every team's work in the project unit on the default team's sprints, with `by_team` per sprint), then `teams` (each team on its own sprints and unit). Includes `unit` and `unit_reason` overall and per team |
| `get_forecast` | `sprint`, `item` | Pace simulation (`method`: `"pace simulation"`, plus `method_note`; dates can differ from the simple average in `get_rollup` and `get_project_summary`): remaining backlog points or items at recent sprint starts and now, sampled velocities, `runs`, `seed` (derived from the team name so a team's dates match in team and whole-project scope), `done_50` and `done_85` sprints and dates, and median with 15%–85% range. In whole-project scope, includes per-team breakdowns (`by_date` and `teams`, each with its own `seed`). With `item` (epic or feature ID): forecasts that item's open work in the team unit. When there is no past history, `remaining` holds only now and `notes` says so. Includes `unit` and, when it matches the chosen unit, `unit_reason`. Every entry in `teams` has a `unit`, the one used by the forecast; `unit_reason` is omitted when that differs from the team's own unit. `velocities_unit` gives the unit of `velocities`: the default team's own unit, which can differ from `unit`. `left_out_items` counts the open items without points that the dates leave out, also when `left` counts them (0 when none) |
| `get_cycle_time` | `sprint`, `limit` | Finished items of the last 6 sprints with cycle time (activated to closed), 85th percentile and median (at least 5 finished items), `trend` against the prior 6 sprints, and `outliers` over 1.5x the 85th percentile |
| `get_critical_path` | `sprint` | Longest open dependency chain in the sprint by points or items, item estimates (median cycle time or pace), days left, `verdict` (`on-track`, `at-risk`, `late`), and reason. Includes `unit_reason` only when estimating by pace; in count, `items` replaces `points` |
| `search_items` | `query`, `type`, `state`, `open_only`, `limit` | Work items matching `query` in title or ID, filtered by type, state, or open status |
| `get_item` | `id` (required) | Item fields, parent, children, dependency links, rolled-up card, wave, readiness, `waiting_on`, `assessed_target` and `link_dates` |
| `export_table` | `query`, `status`, `ready_only`, `priority`, `bom` | The Table view as CSV text (RFC 4180, CRLF) instead of JSON; writes no file |

## Report (PDF)

`adomap-mcp report` writes the [report](views.md#report-pdf) of a project as a PDF file. It is a command for a terminal or a scheduled job, not a tool for the assistant.

```sh
npx -y adomap-mcp report --project "Atlas" --refresh --leave-out-people --out atlas.pdf
```

| Option | Meaning |
|---|---|
| `--project NAME` | Project name or ID. Default: the app's active project. |
| `--refresh` | Fetch fresh data first (read-only). Default: the app's cached data. |
| `--card-level NAME` | Level of the cards, for example `Stories`. Default: as in a new project in the app. |
| `--paper A4\|Letter` | Paper size. Default: `A4`. |
| `--leave-out-people` | Leave out assignees and external owners. |
| `--out FILE` | File to write. Default: `<project>-report-<date>.pdf` in the current folder. |
| `--force` | Replace the file if it exists. The old file stays until the new one is complete. |

The command prints the name of the file. Warnings go to `stderr`, for example about characters that the font does not have.

| Exit code | Meaning |
|---|---|
| `0` | The report is complete. |
| `1` | There is no report: wrong options, no data, or the file exists already. |
| `3` | The report is written, but parts are missing because the history could not be read. `stderr` says which parts and why, and page 1 lists them. |

The command has no **What changed**, because your last reading is kept in the browser, and it does not apply filters or snoozes. The charts read history through `adomap-cli history`, so they need a connection to the server. All charts share one read, with at most 5 minutes for each 60 points in time. After a failed read the command does not ask again.

## Errors

| Message | What to do |
|---|---|
| `adomap-cli not found (looked in ...)` | Install the desktop app, or set `ADOMAP_BIN`. |
| `ADOMAP_BIN is "...", which is not a file` | Fix or unset `ADOMAP_BIN`. |
| `adomap-cli: <message> [<code>].` | Check the error code in [cli.md](cli.md#errors). If there is no cached data, pass `refresh: true`. |
| `adomap-cli printed snapshot format N ...` | Desktop app and `adomap-mcp` versions do not match; use the package version named in the message. |
| `adomap-cli refused its arguments` | Same version mismatch (for pace tools, an app too old for `adomap-cli history`). |
| `adomap-cli did not finish within N s` | Refresh the project in the desktop app, then call without `refresh`. |
| `No sprint named ...`, `no level named ...`, `Work item N is not in the data ...` | Pick one of the valid values listed in the message. |
| `Input validation error: ...` | Fix the argument type, range, missing `id`, or unknown argument name. |

## Security

- **Read-only:** spawns only `adomap-cli` (`snapshot` and `history`). The tools write no files. Only `adomap-mcp report` writes one: the PDF you ask for. No network connections of its own; `readOnlyHint` is set on every tool.
- **No credentials in Node:** tokens, keyring, TLS, Entra ID, and Windows sign-in stay in `adomap-cli`.
- **In-memory images and clean stdio:** chart PNGs render in memory (no browser or temp files). `stdout` carries MCP only; `stderr` is for internal errors.

## Building and testing

```sh
npm ci && npm ci --prefix mcp
npm run --prefix mcp check    # lint, typecheck, tests, and bundle in mcp/dist/
```

The bundle (`mcp/dist/`) has no runtime dependencies. `report.js` holds the PDF library and loads only for the report command. To test against the mock server, build `adomap-cli` (`cargo build -p adomap-cli`), set `ADOMAP_BIN`, and run `node mcp/dist/adomap-mcp.js` from an MCP client.

The package shares the app's version (`scripts/check-version.sh`, `scripts/bump-version.sh`) and is published to npm by the release workflow.

## Not verified

- Client setup commands: written from each client's documentation, not tested in every client.
- macOS and Windows: default `adomap-cli` locations, spawning `adomap-cli.exe`, and chart images verified on Linux only.
- Real server: tested against the mock server only.
