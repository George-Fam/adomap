# Diagnose mode

Diagnose mode writes a trace of every request the desktop app sends to the server and of every response it gets. It covers process detection, refreshes, each `api-version` probe and each sign-in round. Use it when the app does not work with a server: detection is where server differences most likely show up.

The web extension has no diagnose mode yet.

## Turn it on

- In **Settings**, check **Diagnose mode** and save. It applies from the next refresh or detection.
- Or start the app with `--diagnose`, for that run only: `adomap --diagnose`. In development: `npm run dev -- -- -- --diagnose` (npm takes the first `--`, `tauri dev` the second, and passes what follows the third to the app).

## Where the trace is

One file per run of the app, created at the first traced request:

| Platform | Folder |
|---|---|
| Linux | `~/.local/share/io.github.adomap/traces/` |
| macOS | `~/Library/Application Support/io.github.adomap/traces/` |
| Windows | `%APPDATA%\io.github.adomap\traces\` |

**Reveal trace**, next to the checkbox in **Settings**, shows this run's file in the file manager.

The file is `trace-<start time>-<process id>.log`, readable by your user only on Linux and macOS. The app keeps the five newest trace files and deletes older ones.

## What it holds

For each response: the method, the path and query (with `api-version`), the sign-in round, the status, the response headers and the response body. JSON bodies are pretty-printed. A body is cut after 64 KiB of text.

A request that got no usable response is written with its error: a connection or TLS failure, a sign-in that failed before or between rounds, a server certificate that changed during sign-in, or a body that could not be read.

Work item ids, project and node ids, types, states, area and iteration paths, field reference names, and collection, project and team names stay as the server sent them: they are what a trace is for.

## What it never holds

- The token, the `Authorization` header, or any other credential the app sent. A server that echoes one back has it removed too, as sent and percent-encoded (`Basic%20…`).
- `Cookie`, `Set-Cookie` and `X-VSS-UserData` values.
- The tokens and parameters of sign-in challenges: in any header whose name ends in `-Authenticate` (`WWW-Authenticate`, `Proxy-Authenticate`, `LFS-Authenticate` …) only the scheme names (`Negotiate`, `NTLM`, `Basic`) remain.
- User names and passwords in URLs, and `token=`, `pat=` and `password=` values.
- Host names in URLs. In every absolute URL (`https://…`, percent-encoded `https%3A%2F%2F…`, scheme-relative `//host/…`), the server's host becomes `<server>` and any other host `<host-1>`, `<host-2>`, and so on; the path stays. The server is the host the app connects to, and any name the server's own responses use for it in API URLs, so a server reached by address or short name is covered too. Its names are also replaced where they appear as a bare word, in any case and in Unicode form.
- Work item titles: each becomes `<title-1>`, `<title-2>`, and so on. The title field is the one your process profile names.
- People: each person becomes `<person-1>`, `<person-2>`, and so on, the same number for the same person throughout the run. The app finds people:
  - in identity objects (a `displayName` with a `uniqueName`, `descriptor` or `id`), in values shaped `Name <DOMAIN\user>` or `Name <email>`, and in the person fields of your profile (assigned to, external owner);
  - by shape in any text, error messages and the percent-encoded `X-TFS-ServiceError` and `X-TFS-SoapException` headers included (decoded in the trace): account names `DOMAIN\user` (quoted or JSON-escaped too), email addresses and user principal names (`user@domain.example`). A `Project\Area` path is not taken for an account: the first segment of a request path, of an area or iteration path, or of the profile's project and iteration fields is a path root;
  - by a name, account or id seen earlier in the run, replaced as a whole word only: not inside a longer word or a dotted name (`System` stays in `System.State`), not in JSON keys, not in the request path, and never inside another placeholder.
- Identity ids and descriptors: an identity's `id` and `descriptor` (`win.<encoded SID>` and the like) get that person's placeholder, and so do the URLs that hold them (`url`, `imageUrl`, `_links`). Any value under a `descriptor` key, any subject descriptor (`win.`, `aad.`, `msa.`, `svc.`, `vssgp.` and other types) and any user SID (`S-1-5-21-…`) also becomes a placeholder, wherever it appears, query strings included. A group gets a `<person-N>` placeholder too.
- Request headers and request bodies.

All of this happens before a body is cut, so a cut never leaves part of a name, host or credential.

Words that look like a credential (for example `Basic` or `Bearer` followed by text, or `Authorization:` followed by a value) are replaced with `<redacted>`, even in work item text.

## Before you share a trace

Placeholders are a best effort; the trace is meant to be shared, so it replaces when in doubt. Read it, and remove what you cannot share:

- A name the app never saw as an identity, an account, an address or a profile person field stays as it is, for example a first name alone in a description or a custom text field. An identity id (a GUID) is replaced only once it was seen in an identity object.
- A known name is replaced wherever it stands as a word, so a person whose display name is an ordinary word (for example `Test`) also replaces that word in other text.
- A `Word\word` pair in text is taken for an account unless its first part is a known path root, so a path of another project, or an escape such as `\n` in a body that is not valid JSON, may become a placeholder.
- Host names other than the server's are replaced in URLs only, not as bare words.
- JSON keys are kept as the server sent them.
- Work item fields other than titles and people also stay. Process detection runs before a profile exists, but it reads no titles or person fields.
