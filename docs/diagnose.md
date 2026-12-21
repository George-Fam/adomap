# Troubleshooting and Diagnose mode

How to fix common server or extension errors and capture a metadata-only Diagnose mode trace.

## Common issues

### Public URL mismatch (web extension on Azure DevOps Server)

If you open Azure DevOps Server at a different address than its configured Public URL, the web extension refuses requests and shows:

> You opened Azure DevOps at {page}, but its Public URL is {public}. Open Azure DevOps at {public}, or ask an admin to update the Public URL.

Fix: open Azure DevOps at `{public}` in your browser, or ask an administrator to update the Public URL in the Azure DevOps Server Administration Console.

### Throttling (Azure DevOps Services and busy servers)

When Azure DevOps asks adomap to slow down (`Retry-After`, `X-RateLimit-Remaining`, or `X-RateLimit-Delay` headers), adomap paces its requests and waits before retrying. If the server still refuses after retries, or asks for a long wait, adomap shows:

> The server is throttling requests; try again in N s.

Fix: wait the suggested number of seconds and refresh again.

## Diagnose mode

Diagnose mode writes a metadata-only trace of every HTTP exchange the desktop app makes. It covers connection issues, sign-in rounds, `api-version` probes, throttling waits, and server errors. Use it when the app does not work with a server.

The web extension has no diagnose mode yet.

### Turn it on

- In **Settings**, check **Diagnose mode** and choose **Save**. It applies from the next refresh or detection.
- Or start the app with `--diagnose` for that run only: `adomap --diagnose`. In development: `npm run dev -- -- -- --diagnose`.

### Where the trace is

One file per run of the app, created at the first traced request:

| Platform | Folder |
|---|---|
| Linux | `~/.local/share/io.github.adomap/traces/` |
| macOS | `~/Library/Application Support/io.github.adomap/traces/` |
| Windows | `%APPDATA%\io.github.adomap\traces\` |

Choose **Reveal trace** next to the checkbox in **Settings** to open the file in your file manager.

The file is named `trace-<start time>-<process id>.log`, readable by your user only on Linux and macOS. The app keeps the five newest trace files and deletes older ones.

### Format

Each trace file uses JSON Lines (one JSON object per line). The first line is a header:

```json
{"adomap": "<version>", "trace_format": 2}
```

Each line after the header is one event:

- `exchange`: an HTTP response, including each sign-in round and `api-version` probe.
- `error`: a request that failed before getting a usable response.
- `wait`: a pause for server throttling or pacing.

### What it holds

- **Request**: HTTP method, path template, and selected query values (`api-version`, `$top`, `$skip`, `$depth`, `$expand`, `asOf`), plus item counts for `ids` and `fields`.
- **Path templates**: collection, project, and team names become shape hints such as `{project: len 5, space}`. After `_apis`, only known resource words and work item IDs stay; GUIDs become `{id}` and other segments become `{name: ...}`.
- **Response**: sign-in round, duration, HTTP status, content type, and body size in bytes.
- **Headers**: authentication scheme names (`Negotiate`, `NTLM`, `Basic`, `Bearer`, `Digest`, `Kerberos`), `Retry-After` and rate-limit headers, GUID correlation IDs, and for redirects only whether `Location` stays on the same host and its scheme.
- **Errors**: for `4xx` and `5xx` responses, only the server error code (for example `TF400813`) and its error type (`typeKey`). For failed requests, only the app's error code, its own short error message, and the failure kind (such as `timeout`, `connect`, or a TLS reason).

### What it never holds

- Response bodies and request bodies.
- Server error messages.
- Work item titles, fields, or text.
- People, emails, accounts, or identity IDs.
- Host names, server addresses, or URLs with credentials.
- Tokens, `Authorization` headers, cookies, request headers, or other header values.

Nothing is scrubbed from free text, because no free-form text is copied into the trace.

### Before you share a trace

You can open the `.log` file in a text editor to inspect it before sharing. Every line holds metadata only.

For problems with process detection (wrong types, states, levels, or fields), send the profile instead: open **Profile**, then choose **Export JSON**.
