# adomap-cli

`adomap-cli` prints the desktop app's data as JSON. It is for scripts and for the MCP package (`adomap-mcp`), which reads its output. It is a console program: it never opens a window.

It ships with the desktop app:

| Package | Where |
|---|---|
| Windows installer | Next to `adomap.exe` in the install folder, by default `%LOCALAPPDATA%\adomap\adomap-cli.exe` (per-user install). Not on `PATH`. |
| Windows portable zip | Next to `adomap.exe`. |
| `.deb`, `.rpm` | `/usr/bin/adomap-cli` |
| AppImage | Inside the image only. Not reachable from outside it. |
| macOS `.dmg` | `adomap.app/Contents/MacOS/adomap-cli` |

Signed Windows builds sign `adomap-cli.exe` too.

## What it reads

The same files and credentials as the app, so set the app up first:

- The settings, profiles and cache in the app's data directory (`io.github.adomap` under `$XDG_DATA_HOME` or `~/.local/share` on Linux, `~/Library/Application Support` on macOS, `%APPDATA%` on Windows).
- The token from the system keyring, the CA file and the Windows sign-in, as set in the app's settings.

With `--refresh` it sends the same read-only requests as the app's Refresh, through the same allowlist. It never writes to the server.

It never changes the app's files or the keyring either, so it is safe while the app runs. A token saved by adomap 0.3 is read where it is; only the app moves it to its current place. What a refresh fetches is printed, not cached: the app's cache changes only when the app refreshes. A project whose id and process the app has not learnt yet (one added but never refreshed in the app) is looked up again on each `--refresh`.

Without `--refresh` it reads only the app's files: no keyring, no request.

## `adomap-cli snapshot`

```text
adomap-cli snapshot [--project <name or id>] [--refresh]
```

- `--project`: a project tracked in the app, by name (any case) or id. Default: the project the app shows.
- `--refresh`: fetch fresh data and print it. Without it, the last data the app fetched for that project is printed.

### Output

One JSON object on stdout:

```json
{
  "format": 1,
  "app_version": "0.3.1",
  "project": { "id": "00000000-0000-4000-8000-000000000001", "name": "Atlas", "team": "" },
  "profile": { "format": 2, "id": "agile-preset", "name": "Agile (preset)", "levels": [], "types": [], "links": {}, "fields": {} },
  "profile_source": "pinned",
  "overlay": { "wiql_filter": "", "area_path": "", "hidden_types": [], "hidden_states": [] },
  "fetched_at": 1797647780,
  "refreshed": true,
  "snapshot": { "items": [], "dependencies": [], "iterations": [], "warnings": [] }
}
```

(`profile` and `snapshot` are shortened here.)

- `format`: the version of this shape. It changes when a field is removed, renamed or changes meaning, not when one is added. A reader refuses a format it does not know.
- `profile`, `overlay`, `profile_source` and `snapshot` have the same shape as the app's generated TypeScript types `Profile`, `ProjectOverlay`, `ProfileSource` and `Snapshot` (`src/api/generated/`).
- `overlay` is already applied to the query, so to `snapshot`.
- `fetched_at`: Unix seconds of the fetch the data comes from. `refreshed`: whether this run fetched it.

### Errors

One line on stderr, and exit code 1:

```text
adomap-cli: error [no_token]: No access token saved for this server. Save one in the adomap app (Settings).
```

The word in brackets is the app's error code (`no_token`, `no_profile`, `not_found`, `auth`, `tls`, `network`, ...). A usage error exits with code 2 and prints the usage. No output ever holds a token, an `Authorization` header or a URL with credentials.

Common cases:

| Error | What to do |
|---|---|
| `invalid_input`: no adomap settings | Open the app once and choose a project. |
| `storage`: the settings could not be read | Open the app once: it migrates settings from an older version. Damaged settings must be entered again in the app. |
| `not_found`: no tracked project named ... | Use a name or id from the list in the message, or add the project in the app. |
| `not_found`: no cached data | Run with `--refresh`, or refresh the project in the app. |
| `invalid_input`: more than one tracked project is named ... | Use one of the ids in the message. |
| `no_profile` | Detect the process or load a preset in the app. |
| `no_token`, `auth` | Save a valid token in the app's settings. |
