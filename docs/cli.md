# adomap-cli

`adomap-cli` is a console program that prints adomap's project data and history as JSON for scripts and `adomap-mcp`. It never opens a window.

It ships with the desktop app and also works without it (see [Without the desktop app](#without-the-desktop-app)).

| Package | Location |
|---|---|
| Windows installer | Next to `adomap.exe` in the install folder, by default `%LOCALAPPDATA%\adomap\adomap-cli.exe` (not on `PATH`). |
| Windows portable zip | Next to `adomap.exe`. |
| `.deb`, `.rpm` | `/usr/bin/adomap-cli` |
| AppImage | Inside the image only (not reachable from outside). |
| macOS `.dmg` | `adomap.app/Contents/MacOS/adomap-cli` |

Signed Windows builds sign `adomap-cli.exe` too. To build from source, see [CONTRIBUTING.md](../CONTRIBUTING.md#build-adomap-cli).

## What it reads

`adomap-cli` reads the desktop app's data directory (`io.github.adomap` under `$XDG_DATA_HOME` or `~/.local/share` on Linux, `~/Library/Application Support` on macOS, `%APPDATA%` on Windows) and OS keyring.

- `snapshot`, `export`, and `history` never modify the app's files or cache, so they are safe to run while the app is open.
- `snapshot` without `--refresh` reads local files only (no keyring, no network).
- With `--refresh` or `history`, it sends read-only requests through the same allowlist as the app; fetched data is printed, not cached.
- When the app's connection uses **Windows account** (Windows) or **Kerberos ticket (experimental)** (Linux), `adomap-cli` uses that sign-in and any Kerberos SPN saved in the app's settings (there is no CLI option for either).
- Only `login` and `logout` modify local state: they update the OS keyring and clear the app's saved work item data (requiring a writable data folder).

### Shared profiles from the web extension

When no local profile matches a project, `snapshot --refresh` and `history` read the shared profile from Azure DevOps extension data (`GeorgeFam.ado-map`, or `--extension <publisher>.<id>`). A local profile always wins.

Token scopes needed for shared profiles and `--server` mode:

- **Work Items (Read)**: work items, queries, iterations, and project lookup.
- **Extension Data (Read)**: shared profiles saved by the web extension.
- **Project and Team (Read)**: needed with `--server` when using `--team` or `--lane-team`.

## `adomap-cli snapshot`

```text
adomap-cli snapshot [--project <name or id>] [--refresh] [--team <name>]
                    [--lane-team <name>]... [--extension <publisher>.<id>]
adomap-cli snapshot --server <url> --collection <name> [--ca-file <pem>] [--entra]
                    --project <name or id> [--team <name>] [--lane-team <name>]...
                    [--extension <publisher>.<id>]
```

- `--project`: tracked project by name (any case) or ID. Default: the active project in the app.
- `--refresh`: fetch fresh data instead of reading the app's cache.
- `--team`: team scope for this run (`--team ""` for the whole project). Without `--server`, requires `--refresh`.
- `--lane-team`: with `--server`, an extra team fetched with `--team` for Roadmap lanes (repeat up to 5 times; without `--server`, uses the app's saved lanes).
- `--extension`: web extension ID for shared profiles (default `GeorgeFam.ado-map`).
- `--server`, `--collection`, `--ca-file`, `--entra`: see [Without the desktop app](#without-the-desktop-app).

### Output

One JSON object on stdout (shortened here):

```json
{
  "format": 3,
  "app_version": "0.7.0",
  "project": { "id": "00000000-0000-4000-8000-000000000001", "name": "Atlas", "team": "", "lane_teams": [], "team_units": {} },
  "profile": { "format": 2, "id": "agile-preset", "name": "Agile (preset)", "levels": [], "types": [], "links": {}, "fields": {} },
  "profile_source": "pinned",
  "overlay": { "wiql_filter": "", "area_path": "", "hidden_types": [], "hidden_states": [] },
  "fetched_at": 1797647780,
  "refreshed": true,
  "sign_in": 1,
  "snapshot": { "items": [], "dependencies": [], "iterations": [], "warnings": [], "calendar": null }
}
```

- `project.team_units`: an object of team names mapped to `"points"` or `"count"`. Only teams with a manually chosen unit appear.
- `format`: output schema version (currently `3`). Changes only on breaking changes.
- `snapshot.items` (format 3): also includes link-only items so that `snapshot.dependencies` can be judged. Scripts must leave them out of counts: exclude any item whose type is in `profile.hidden_types` or `overlay.hidden_types`, or is in no level of `profile.levels` and not in `profile.dependency_types`.
- `profile`, `overlay`, `profile_source`, and `snapshot` match the generated TypeScript types in `src/api/generated/`.
- `overlay` is already applied to `snapshot`.
- `fetched_at`: Unix seconds of the fetch. `refreshed`: whether this run fetched fresh data.
- `sign_in`: number that changes at each sign-in, so readers can drop data from an earlier sign-in.

## `adomap-cli export`

```text
adomap-cli export --format json [snapshot options]
```

Prints the same JSON as `snapshot` (JSON only; never holds credentials). Redirect stdout to save to a file. For CSV, use **Export CSV** in the app or `export_table` in `adomap-mcp`.

## `adomap-cli history`

```text
adomap-cli history --instants <t1,t2,...> [--iteration <path>] [--project <name or id>]
                   [--extension <publisher>.<id>]
```

Prints work items as they were at past UTC instants (used by Sprint charts and `adomap-mcp`). Requires the desktop app's settings (no `--server` form).

- `--instants`: comma-separated UTC instants (`YYYY-MM-DDTHH:MM:SSZ`), at most 60. Future instants are returned in `future`.
- `--iteration`: restrict to items in or below this iteration path. Absent: whole backlog.
- `--project`, `--extension`: same as `snapshot`.

Past instants already in the app's cache are read from disk; missing instants and "now" are fetched read-only from the server and not written to cache. Output has `format`, `app_version`, `project`, `snapshots`, `future`, and `warnings` (matching `HistoryResult` in `src/api/generated/`). `history` uses the same `format` number (`3`), and its content did not change.

## `adomap-cli login` and `logout`

```text
adomap-cli login [--server <url> --collection <name> [--ca-file <pem>]] [--project <name or id>] [--entra]
adomap-cli logout [--server <url> --collection <name> [--ca-file <pem>]]
```

- **Personal access token**: `login` reads a token from stdin (never an argument or environment variable; input is not echoed in a terminal), checks it with one read-only request, and saves it in the OS keyring under the same entry the desktop app uses. If terminal echo does not return after interruption, run `stty sane`.
- **Microsoft Entra ID (`--entra`, Services only)**: uses the device-code flow for a work or school account (personal Microsoft accounts are not supported; some organizations block device code). `login --entra` prints a URL and code to enter in any browser, waits for sign-in, checks it with one read-only request, and saves the refresh token in the OS keyring (`entra:` prefix). The only identity requests go to `https://login.microsoftonline.com/organizations`. Without `--server`, a desktop connection already set to Entra ID uses this flow automatically.
- **Logout**: `logout` deletes the connection's PAT and Entra ID sign-in from the OS keyring (including any unmigrated 0.3 token).
- Both `login` and `logout` clear the app's saved work item data and need a writable data folder.

```sh
# Linux, macOS: type the token (not echoed) or pipe it
adomap-cli login --server https://tfs.example.com/tfs --collection DefaultCollection
pass show adomap | adomap-cli login --server https://tfs.example.com/tfs --collection DefaultCollection

# Azure DevOps Services with Entra ID
adomap-cli login --entra --server https://dev.azure.com --collection example-org
```

On Windows PowerShell, you can pipe a token with `Get-Clipboard | adomap-cli login ...`.

## Without the desktop app

Pass `--server` and `--collection` (and `--ca-file` for a private CA) on each command. For Azure DevOps Services, use `--server https://dev.azure.com --collection <org>`.

```sh
adomap-cli login    --server https://tfs.example.com/tfs --collection DefaultCollection
adomap-cli snapshot --server https://tfs.example.com/tfs --collection DefaultCollection --project Atlas
```

- Requires HTTPS (`http://` is refused). Sign in with a PAT, or add `--entra` for Entra ID on Services.
- `snapshot` requires `--project` and always fetches fresh data using the shared profile from the web extension.
- Unknown `--team` or `--lane-team` names return `not_found` with the list of valid teams.

## Errors

Errors print on stderr with exit code 1 (usage errors exit with code 2). Output never includes a token, `Authorization` header, or URL with credentials.

```text
adomap-cli: error [no_token]: No access token saved for this server. Save one in the adomap app (Settings), or run adomap-cli login (login --entra for an Entra ID sign-in).
```

| Error | What to do |
|---|---|
| `invalid_input`: no adomap settings | Open the app once and choose a project, or pass `--server` and `--collection`. |
| `storage`: settings could not be read | Open the app once to migrate older settings, or re-enter damaged settings in the app. |
| `not_found`: no tracked project / no team | Pick a name or ID from the list in the error message. |
| `not_found`: no cached data | Run with `--refresh`, or refresh the project in the app. Also prints `adomap-cli: sign_in <n>` on stderr. |
| `no_profile` | Detect a process or load a preset in the app, or save a shared profile in the web extension and run with `--refresh`. |
| `no_token`, `auth` | Save a valid token in **Settings**, or run `adomap-cli login` (or `login --entra`). |
| `forbidden` or `auth` on shared profiles | Add the **Extension Data (Read)** scope to your token. |
| `server`: extension likely not installed | Verify the extension is installed in the collection, or pass `--extension <publisher>.<id>`. |
| `server`: The server is throttling requests; try again in N s. | Wait the suggested time and run the command again. |
