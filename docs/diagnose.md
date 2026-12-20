# Troubleshooting and Diagnose mode

How to fix common server or extension errors and capture a redacted Diagnose mode trace.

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

Diagnose mode writes a trace of every request the desktop app sends to the server and every response it gets. It covers process detection, refreshes, each `api-version` probe, each sign-in round, and throttling waits. Use it when the app does not work with a server.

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

### What it holds

For each response: the HTTP method, path and query (with `api-version`), sign-in round, status, response headers, and response body. JSON bodies are pretty-printed and cut after 64 KiB of text.

Failed requests record their error (connection or TLS failure, sign-in failure, certificate change during sign-in, or unreadable body).

Work item IDs, project and node IDs, types, states, area and iteration paths, field reference names, and collection, project, and team names stay as the server sent them.

### What it never holds

- Tokens, `Authorization` headers, or other credentials (including if echoed back by the server, raw or percent-encoded).
- `Cookie`, `Set-Cookie`, and `X-VSS-UserData` values.
- Sign-in challenge tokens: in `*-Authenticate` headers, only scheme names (`Negotiate`, `NTLM`, `Basic`) remain.
- User names and passwords in URLs, and `token=`, `pat=`, or `password=` values.
- Host names in URLs and UNC paths: your server's host becomes `<server>`, and other hosts become `<host-1>`, `<host-2>`, and so on. Paths stay.
- Work item titles: each becomes `<title-1>`, `<title-2>`, and so on.
- People: each person becomes `<person-1>`, `<person-2>`, and so on across the run, matched from identity objects, profile person fields, emails, UPNs, and `DOMAIN\user` accounts (path fields and path roots are left intact).
- Identity IDs, descriptors (`win.`, `aad.`, `msa.`, `svc.`, `vssgp.`), and Windows SIDs (`S-1-5-21-...`).
- Request headers and request bodies.

Redaction runs before a body is cut, so truncation never leaves part of a secret or name.

Words that look like credentials are replaced with `<redacted>` even in work item text (values after `Basic`, `Bearer`, `Negotiate`, or `NTLM`, and text after `Authorization` to the end of the line or JSON value).

### Before you share a trace

Redaction is best effort. Read the trace before sharing it and remove anything sensitive:

- Names the app never saw as an identity, address, account, or profile person field stay as written (for example, a first name in a description). An identity GUID is replaced only after it appears in an identity object.
- A known display name is replaced wherever it appears as a whole word.
- Lowercase unquoted accounts from an unseen domain (`corp\kim` in a comment) stay.
- Host names other than the server's are replaced in URLs and UNC paths only, not as bare words. Unusual encodings (half-encoded URLs, HTML entities, bare `host:port`, UPNs without a dot) stay.
- Server aliases that never appear in `/_apis/` URLs are replaced as `<host-N>` in URLs and stay as bare words.
- JSON keys and work item fields other than titles and people stay as sent.
