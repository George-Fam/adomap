# 0007: Metadata-only diagnose trace

Status: Accepted
Date: 2026-12-21

## Context

TLS, Kerberos, proxy, throttling, and API errors happen on users' machines where maintainers cannot connect directly. Users need a trace they can share safely without exposing credentials, server names, people, or work item text.

## Decision

Desktop Diagnose mode (`crates/adomap-app/src/infra/trace.rs`, enabled with `--diagnose` or `Settings::diagnose`) writes a metadata-only trace in JSON Lines format (`traces/trace-<unix seconds>-<pid>.log`, owner-only on Unix, keeping the five newest files). Each file starts with a header (`{"adomap": "<version>", "trace_format": 2}`), followed by one JSON object per `exchange`, `error`, or `wait` event.

Every event records only checked metadata fields:

- Request: elapsed time, HTTP method, path template, selected query values (`api-version`, `$top`, `$skip`, `$depth`, `$expand`, `asOf`), and item counts for `ids` and `fields` (other query keys become `<value>` or are counted).
- Path templates: collection, project, and team names become shape hints such as `{project: len 5, space}`. After `_apis`, only known resource words and work item IDs stay; GUIDs become `{id}`, and other segments become `{name: ...}`.
- Response (`exchange`): sign-in round, duration, HTTP status, content type, body size in bytes (or `body_read: false`), authentication scheme names (`Negotiate`, `NTLM`, `Basic`, `Bearer`, `Digest`, `Kerberos`), `Retry-After` and `X-RateLimit-*` headers, GUID correlation IDs (`activity_id`, `e2e_id`, `process_id`), and for `3xx` redirects only whether `Location` stays on the same host and its scheme.
- Errors: for `4xx` and `5xx` responses, only the leading `TF`/`VS` error code and identifier `typeKey`. For failed requests (`error`), only the app's error code, its own fixed short sentence, and the failure kind (`timeout`, `connect`, `send`, `broken`, or a TLS reason).
- Waits (`wait`): status, wait duration in seconds, wait kind (`throttled` or `paced`), and retry attempt.

Any value that fails its shape check is written as `<value>` or `<other>`. As a last guard, `request::scrub_sent` strips sent credentials and received challenges from every string and key.

The trace never records request or response bodies, server error messages, work item titles or text, people, host names, cookies, or request headers. Reporting code records facts without classifying, interpreting, or diagnosing; the reader of the file does the diagnosis. For process detection problems, users share the profile instead via **Profile** then **Export JSON**.

## Alternatives considered

- A scrubber over full response bodies: best-effort redaction that leaks by default and is hard to prove safe.
- An allowlist-based trace over response bodies: about 2,700 lines of code for little extra value.
- No trace: no help with TLS, Kerberos, or proxy problems on a user's machine.

## Consequences

- Good: safe by construction because no free-form text enters the trace, while still showing TLS, auth, proxy, throttling, and API version failures.
- Bad: does not carry response payloads for process detection problems (handled separately by **Profile** then **Export JSON**), and the web extension has no diagnose mode.
