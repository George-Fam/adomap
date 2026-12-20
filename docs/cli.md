# adomap-cli

`adomap-cli` prints the desktop app's data as JSON. It is for scripts and for the MCP package (`adomap-mcp`), which reads its output. It is a console program: it never opens a window.

With `history` it prints the history the Pace panel's charts read. It also works without the desktop app, for teams that use only the web extension: see [Without the desktop app](#without-the-desktop-app).

It ships with the desktop app:

| Package | Where |
|---|---|
| Windows installer | Next to `adomap.exe` in the install folder, by default `%LOCALAPPDATA%\adomap\adomap-cli.exe` (per-user install). Not on `PATH`. |
| Windows portable zip | Next to `adomap.exe`. |
| `.deb`, `.rpm` | `/usr/bin/adomap-cli` |
| AppImage | Inside the image only. Not reachable from outside it. |
| macOS `.dmg` | `adomap.app/Contents/MacOS/adomap-cli` |

Signed Windows builds sign `adomap-cli.exe` too. To build `adomap-cli` from source, see [CONTRIBUTING.md](../CONTRIBUTING.md#build-adomap-cli).

## What it reads

The same files and credentials as the app, so set the app up first:

- The settings, profiles and cache in the app's data directory (`io.github.adomap` under `$XDG_DATA_HOME` or `~/.local/share` on Linux, `~/Library/Application Support` on macOS, `%APPDATA%` on Windows).
- The token from the system keyring, the CA file and the Windows sign-in, as set in the app's settings.

With `--refresh` it sends the same read-only requests as the app's Refresh, through the same allowlist; `history` sends those of the app's pace charts. It never writes to the server.

It never changes the app's files, so it is safe while the app runs. It writes nothing else to disk either: no settings, cache or trace of its own. A token saved by adomap 0.3 is read where it is; only the app moves it to its current place. What a refresh fetches is printed, not cached: the app's cache changes only when the app refreshes. A project whose id and process the app has not learnt yet (one added but never refreshed in the app) is looked up again on each `--refresh`.

It reads the keyring only, with two exceptions, both asked for by name:

- `adomap-cli login` saves a token in the keyring.
- `adomap-cli logout` deletes the connection's token, and a token of adomap 0.3 the app would still use for it.

`snapshot` without `--refresh` reads only the app's files: no keyring, no request. `history` reads the keyring and asks the server for what the app's cache lacks.

### The team's shared profile

When no local profile resolves for the project, `snapshot --refresh` uses the profile the team shares in the web extension. The extension keeps its profiles in Azure DevOps extension data. The project is looked up first; if a local profile resolves once its process is known, that one is used and extension data is not read. Otherwise the CLI reads it with `GET` requests:

- `adomap-settings/collection`: the collection default and the default of each process.
- `adomap-projects/<project id>`: the profile pinned on the project, and its process.
- `adomap-process-profiles`: the shared profiles.
- Only for a project without a document in `adomap-projects`: `adomap-profiles/profile-<project id>`, where extension versions before 0.4 kept the project's profile. The hub moves it on the project's next load; until then the CLI uses it as the project's pinned profile (id `legacy-project-profile`), with its overlay, without moving it.

A profile still in format 1 is upgraded as the extension does: its WIQL filter becomes the project's overlay.

They are documents of the extension `GeorgeFam.ado-map` (another with `--extension <publisher>.<id>`, e.g. a test build packaged under another publisher), at the collection scope, under `{collection}/_apis/ExtensionManagement/InstalledExtensions/...`. The project's profile is resolved as in the app and the extension: pinned, else its process's default, else the collection default. `profile_source` says which. A project tracked in the app keeps its own overlay. A local profile always wins over a shared one.

**Token scopes.** For this, the token needs the scope **Extension Data (Read)** in addition to **Work Items (Read)**. In CLI-only use (`--server`) the shared profile is always read, so a token for the CLI needs both. Without it, the server answers 401 and the error says the scope may be missing.

- **Work Items (Read)**: the work items, queries and iterations, and the project lookup (on Azure DevOps Server 25H2 the lookup works with this scope alone, as in the app; see the README).
- **Extension Data (Read)**: the web extension's shared profiles.
- With `--server`, `--team <name>` lists the project's teams, which Microsoft's scope list puts under **Project and Team (Read)**. Not checked with a token without it: if `--team` fails with `auth`, add that scope.

If nothing is shared under that id, `snapshot` fails with `no_profile`. An extension that is not installed under that id makes Azure DevOps Server 25H2 answer 500: `snapshot` then fails with `server` and says the extension is likely not installed under that id. In both cases, an extension installed under another id (a test build) is given with `--extension`.

## `adomap-cli snapshot`

```text
adomap-cli snapshot [--project <name or id>] [--refresh [--team <name>]] [--extension <publisher>.<id>]
adomap-cli snapshot --server <url> --collection <name> [--ca-file <pem>] --project <name or id> [--team <name>] [--extension <publisher>.<id>]
```

- `--project`: a project tracked in the app, by name (any case) or id. Default: the project the app shows.
- `--refresh`: fetch fresh data and print it. Without it, the last data the app fetched for that project is printed.
- `--team`: the scope of this run. Absent: the saved scope (the team saved in the app; with `--server`, the whole project). `--team ""`: the whole project. A name: that team's area paths and sprints, with the parents of its items shown as context. It is printed as `project.team`. Without `--server` it needs `--refresh`, because the app's cached data is of its saved team; a team the server does not know then gives warnings and the whole project.
- `--extension`: the web extension whose shared profiles are read ([The team's shared profile](#the-teams-shared-profile)). Default: `GeorgeFam.ado-map`.
- `--server`, `--collection`, `--ca-file`: see [Without the desktop app](#without-the-desktop-app).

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
  "snapshot": { "items": [], "dependencies": [], "iterations": [], "warnings": [], "calendar": null }
}
```

(`profile` and `snapshot` are shortened here.)

- `format`: the version of this shape. It changes when a field is removed, renamed or changes meaning, not when one is added. A reader refuses a format it does not know.
- `profile`, `overlay`, `profile_source` and `snapshot` have the same shape as the app's generated TypeScript types `Profile`, `ProjectOverlay`, `ProfileSource` and `Snapshot` (`src/api/generated/`).
- `overlay` is already applied to the query, so to `snapshot`.
- `fetched_at`: Unix seconds of the fetch the data comes from. `refreshed`: whether this run fetched it.

### Export

```text
adomap-cli export --format json [the options of snapshot]
```

`export --format json` is `snapshot` under another name and prints the same document, with the same options. Redirect it to a file to keep it: the CLI never writes the file itself, and the document holds no token or credential.

`export` makes JSON only. CSV is made in one place, the TypeScript code that builds the Table view's rows (`src/domain/export/csv.ts`), so the CLI does not repeat it: `--format csv` is refused with a pointer to the MCP tool `export_table`, which returns the Table view as CSV text (`status`, `query`, `ready_only`, `priority` filters, `card_level`/`group_level`, `bom` for Excel). The app's own export buttons use the same builder.

### Errors

One line on stderr, and exit code 1:

```text
adomap-cli: error [no_token]: No access token saved for this server. Save one in the adomap app (Settings), or run adomap-cli login (login --entra for an Entra ID sign-in).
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
| `no_profile` | Detect the process or load a preset in the app, or save a shared profile in the web extension's hub and run with `--refresh`. |
| `no_token`, `auth` | Save a valid token in the app's settings, or run `adomap-cli login`. |
| `forbidden` or `auth` from the shared profiles | Give the token the Extension Data (Read) scope. |
| `server`: the web extension is likely not installed under that id | Check that the extension is installed in the collection, or give its id with `--extension`. |
| `server`: The server is throttling requests; try again in N s. | adomap already waited as asked and retried. Wait the suggested time and run the command again. |
| `not_found`: no team named ... | Use a team from the list in the message. |

## `adomap-cli history`

```text
adomap-cli history --instants <t1,t2,...> [--iteration <path>] [--project <name or id>] [--extension <publisher>.<id>]
```

The work items of a tracked project as they were at past instants: the data of the Pace panel's charts, through the app's own history use case. The MCP package's pace tools call it.

- `--instants`: UTC instants, `YYYY-MM-DDTHH:MM:SSZ` (fractional seconds are dropped), comma-separated, at most 60. Instants later than now are not fetched: they are listed in `future`.
- `--iteration`: only the items in this iteration path or below it at each instant (one sprint). Absent: every item of the project's query (the whole backlog).
- `--project`, `--extension`: as for `snapshot`. The app's settings are needed: there is no `--server` form.

Past instants the app has cached for that project come from its cache. The others are fetched with the app's settings, token and TLS settings, through the same read-only allowlist: "now" always is, so `history` reads the keyring and needs the server. What it fetches is printed, not cached. When no local profile resolves for the project, the team's shared profile is used, as for `snapshot --refresh`.

Output, one JSON object on stdout (`snapshots` shortened):

```json
{
  "format": 1,
  "app_version": "0.4.0",
  "project": { "id": "00000000-0000-4000-8000-000000000001", "name": "Atlas", "team": "" },
  "snapshots": [{ "instant": "2026-02-02T00:00:00Z", "past": true, "items": [], "predecessors": [], "dependencies": [] }],
  "future": [],
  "warnings": []
}
```

`snapshots`, `future` and `warnings` have the shape of the generated TypeScript type `HistoryResult` (`src/api/generated/`). `format` is the same version number as `snapshot`'s. Errors are as for `snapshot`.

## `adomap-cli login` and `logout`

```text
adomap-cli login [--server <url> --collection <name> [--ca-file <pem>]] [--project <name or id>] [--entra]
adomap-cli logout [--server <url> --collection <name> [--ca-file <pem>]]
```

`login` reads a personal access token from stdin, checks it with one read-only request, and saves it in the system keyring. It saves nothing if the check fails.

- The token comes from stdin only, never from an argument or an environment variable. Typed at a terminal or a Windows console, it is not echoed. Piped, the first line is read.
- Echo comes back after the prompt, also when it is interrupted (Ctrl-C) or the process is killed: on Linux and macOS a small `sh` watchdog restores the terminal, on Windows a console control handler restores the console. If the terminal still shows no typing, run `stty sane`.
- The check is the project lookup when a project is known (`--project`, else the project the app shows), else the first project of the collection. An answer that is not a project list is refused (`server`).
- The keyring entry is the one the app uses for that server and collection. A token saved with `login` is the app's token too, and the other way round. With `--server`, a collection spelt in another case than in the app's settings (same server) takes the app's spelling, so the entry is the same; `logout --server` does the same.
- Without `--server`, the app's connection is used. A connection that signs in with Windows needs no token: `login` refuses it.

With `--entra` (Azure DevOps Services only, a work or school account: for an organization owned by a personal Microsoft account, use a personal access token), `login` signs in with Microsoft Entra ID instead of reading a token: it prints a web address and a code, you enter the code there in any browser and sign in, and `login` waits (it polls Microsoft's sign-in service every few seconds; the code expires after about 15 minutes). It then checks the sign-in with the same read-only request and saves the refresh token in the keyring, in an entry of its own (`entra:` before the token's entry name). The access token stays in memory. The app uses the same entry when its Authentication setting is Microsoft Entra ID; without `--server`, a connection the app signs in to with Entra ID takes this path without `--entra`. `snapshot` and `history` then use the sign-in; `snapshot --server` needs `--entra` for it. A sign-in that expired or was revoked fails with `no_token`: run `login --entra` again. The only other requests are to `https://login.microsoftonline.com/organizations` (device code and token endpoints, nothing else).

`logout` deletes that keyring entry, and the Entra ID sign-in of the connection. The app then has no token for that connection either. A token saved by adomap 0.3 that the app has not moved yet, and would still use for this connection, is deleted too. To find it with `--server`, `logout` reads the app's settings (only that). If those settings exist but cannot be read, it warns that such a token may remain. When there was no token, it says so and exits with 0.

```sh
# Linux, macOS: type the token (not echoed), or pipe it from a password manager.
adomap-cli login --server https://tfs.example.com/tfs --collection DefaultCollection
pass show adomap | adomap-cli login --server https://tfs.example.com/tfs --collection DefaultCollection
```

On Windows, type the token at the console (not echoed), or pipe it, for example `Get-Clipboard | adomap-cli login ...` in PowerShell.

## Without the desktop app

Give the connection on the command line each time: `--server` and `--collection`, and `--ca-file` for a server behind a private CA. The CLI then reads none of the app's files (except `logout`, above), and keeps no settings of its own: it writes no file at all.

```sh
adomap-cli login    --server https://tfs.example.com/tfs --collection DefaultCollection
adomap-cli snapshot --server https://tfs.example.com/tfs --collection DefaultCollection --project Atlas
```

- The server must use HTTPS (an `http://` address is refused). Sign-in is by personal access token, or by Entra ID with `--entra` (Azure DevOps Services).
- `snapshot` needs `--project`, and always fetches fresh data (there is no cache). The profile and the overlay are the ones the team shares in the web extension ([The team's shared profile](#the-teams-shared-profile)). Without one, it fails with `no_profile`.
- `--team <name>`: a team of the project, by name in any case (see [`--team`](#adomap-cli-snapshot)). With `--server` an unknown team is an error (`not_found`) that lists the project's teams. Absent or `""`: the whole project.
