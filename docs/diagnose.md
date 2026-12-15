# Diagnose mode

Diagnose mode writes a trace of every request the desktop app sends to the server and of every response it gets. It covers process detection, refreshes, each `api-version` probe and each sign-in round. Use it when the app does not work with a server: detection is where server differences most likely show up.

The web extension has no diagnose mode yet.

## Turn it on

- In **Settings**, check **Diagnose mode** and save. It applies from the next refresh or detection.
- Or start the app with `--diagnose`, for that run only: `adomap --diagnose`. In development: `npm run dev -- -- --diagnose`.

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

A request that got no response (connection or TLS failure) is written with its error.

Work item ids, project and node ids, types, states, area and iteration paths, field reference names, and collection, project and team names stay as the server sent them: they are what a trace is for.

## What it never holds

- The token, the `Authorization` header, or any other credential the app sent. A server that echoes one back has it removed too.
- `Cookie`, `Set-Cookie` and `X-VSS-UserData` values.
- The tokens in `WWW-Authenticate` and `Proxy-Authenticate`: only the scheme names (`Negotiate`, `NTLM`, `Basic`) remain.
- User names and passwords in URLs, and `token=`, `pat=` and `password=` values.
- The server's host name in URLs, in any case and with or without a port: it becomes `<server>`.
- Work item titles: each becomes `<title-1>`, `<title-2>`, and so on. The title field is the one your process profile names.
- People's names, account names and email addresses: each person becomes `<person-1>`, `<person-2>`, and so on, the same number for the same person throughout the run. The app finds people in identity objects (a `displayName` with a `uniqueName`, `descriptor` or `id`), in values shaped `Name <DOMAIN\user>` or `Name <email>`, and in the person fields of your profile (assigned to, external owner). A name found once is also replaced in any later text, such as comments or error messages.
- Identity ids and descriptors: an identity's `id` and `descriptor` (`win.<encoded SID>` and the like) get that person's placeholder, and so do the URLs that hold them (`url`, `imageUrl`, `_links`). Any value under a `descriptor` key, any subject descriptor (`win.`, `aad.`, `msa.`, `svc.`, `vssgp.` and other types) and any user SID (`S-1-5-21-…`) also becomes a placeholder, wherever it appears, query strings included. A group gets a `<person-N>` placeholder too.
- Request headers and request bodies.

Words that look like a credential (for example `Basic` or `Bearer` followed by text) are replaced with `<redacted>`, even in work item text.

## Before you share a trace

Placeholders are a best effort. Process detection runs before a profile exists, but it reads no titles or person fields. A name the app never saw in one of the forms above stays as it is, for example in a description or a custom text field. An identity id (a GUID) is replaced only once it was seen in an identity object. Work item fields other than titles and people also stay. Read the trace, and remove what you cannot share.
