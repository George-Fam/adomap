//! Diagnose mode: a metadata-only trace of every HTTP exchange the native transport makes
//! (security-sensitive: the trace must never hold a credential).
//!
//! - On when the app was started with `--diagnose`, or when `Settings::diagnose` is set. The
//!   check runs each time a transport is built, so a saved toggle applies from the next
//!   refresh or detection on.
//! - One file per session, `traces/trace-<unix seconds>-<pid>.log` in the app data directory,
//!   owner-only on Unix, created at the first traced event. Older trace files are deleted so
//!   that at most `KEEP` remain.
//! - Format: JSON Lines. A header line (`{"adomap": <version>, "trace_format": 2}`), then one
//!   object per event: `exchange` (a response: each auth round and `api-version` probe),
//!   `error` (a request that got no usable response) and `wait` (a throttling wait).
//! - Metadata only. No body, no message from the server, no free text: nothing needs
//!   scrubbing. Every value is a number, a Boolean, a fixed word, a short checked token, a
//!   GUID, an HTTP date or a shape hint (`{project: len 5, space}`). A value that fails its
//!   check is written as `<value>`.
//!   - Path: a template (`template`). The collection, project and team segments (and any
//!     segment that is one of those names or a lane team's) become hints; after `_apis/` a
//!     segment stays only when it is in `VOCABULARY` or a number; a GUID becomes `{id}`,
//!     anything else a `{name: …}` hint. Never the scheme, host or user information.
//!   - Query: the values of `KEPT_QUERY` keys; the number of `ids` and `fields`; any other
//!     key with `<value>`.
//!   - Response headers: the media type, challenge scheme names, `Retry-After`,
//!     `X-RateLimit-*`, GUID-shaped correlation ids, and on a `3xx` whether `Location` stays
//!     on the same host and its scheme. No other header, no request header.
//!   - Error responses (`4xx`, `5xx`): the leading `TFnnnnnn` / `VSnnnnnn` code of the JSON
//!     body's `message` (nothing else of it) and the `typeKey` when it is an identifier.
//!   - App errors: the `ErrorCode`, the app's own sentence (cut before any detail: `(` or
//!     `: `) and the failure kind (timeout, connect, a TLS kind).
//! - Last guard: every string and key of an event goes through `request::scrub_sent` with the
//!   credentials sent and challenges received for the request.
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use adomap_core::azure_devops::request::{scrub_sent, Roots};
use adomap_core::azure_devops::transport::Scope;
use reqwest::header::HeaderMap;
use reqwest::Url;
use serde_json::{json, Map, Value};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::Target;

/// Folder of the trace files, in the app data directory.
const DIR: &str = "traces";
/// Trace files kept, the current one included.
const KEEP: usize = 5;
/// Version of the line format, in the header line.
const TRACE_FORMAT: u32 = 2;
/// Query keys whose value is written, when it is a short token.
const KEPT_QUERY: [&str; 6] = ["api-version", "$top", "$skip", "$depth", "$expand", "asOf"];
/// Query keys whose value is a comma-separated list: written as its length.
const COUNTED_QUERY: [&str; 2] = ["ids", "fields"];
/// Longest token written as is.
const MAX_TOKEN: usize = 40;
/// Rate-limit headers and their key in `ratelimit`.
const RATE_HEADERS: [(&str, &str); 5] = [
    ("x-ratelimit-resource", "resource"),
    ("x-ratelimit-delay", "delay"),
    ("x-ratelimit-limit", "limit"),
    ("x-ratelimit-remaining", "remaining"),
    ("x-ratelimit-reset", "reset"),
];
/// Correlation headers (written when they are a GUID) and their key.
const ID_HEADERS: [(&str, &str); 3] = [
    ("activityid", "activity_id"),
    ("x-vss-e2eid", "e2e_id"),
    ("x-tfs-processid", "process_id"),
];
/// Challenge headers and their key: scheme names only.
const CHALLENGE_HEADERS: [(&str, &str); 2] = [
    ("www-authenticate", "authenticate"),
    ("proxy-authenticate", "proxy_authenticate"),
];
/// Scheme names written from a challenge header; any other first word is `<other>`.
const SCHEMES: [&str; 6] = ["Negotiate", "NTLM", "Basic", "Bearer", "Digest", "Kerberos"];
/// URL path segments written as they are: the app's resource names.
const VOCABULARY: [&str; 32] = [
    "_apis",
    "wit",
    "work",
    "fields",
    "workitemtypes",
    "states",
    "workitemrelationtypes",
    "workitemtypecategories",
    "classificationnodes",
    "iterations",
    "areas",
    "teamsettings",
    "teamdaysoff",
    "teamfieldvalues",
    "backlogconfiguration",
    "projects",
    "teams",
    "wiql",
    "workitemsbatch",
    "workitems",
    "connectiondata",
    "extensionmanagement",
    "installedextensions",
    "data",
    "scopes",
    "default",
    "current",
    "user",
    "collections",
    "documents",
    "properties",
    "processes",
];
/// After these resource segments comes a name or id, never a `VOCABULARY` word.
const NAME_AFTER: [&str; 5] = [
    "projects",
    "workitemtypes",
    "installedextensions",
    "collections",
    "documents",
];
/// After these resource segments, a number is an id and stays.
const ID_AFTER: [&str; 1] = ["workitems"];
/// Longest `typeKey` written.
const MAX_TYPE_KEY: usize = 100;
/// The app's own error sentences that can reach the trace (transport, allowlist and sign-in
/// errors), as they start. An error whose message starts with one (then ends or goes on
/// with a non-alphanumeric character) is written as that entry, the longest that matches;
/// any other message as `<value>`. Only these constants are ever written, never the message.
const FIXED_MESSAGES: [&str; 54] = [
    // Transport (`http`, `request`).
    "The secure connection to the server failed",
    "Could not read the CA certificate file",
    "The CA certificate setting must name a PEM file of at most 1 MiB",
    "The CA certificate file holds no PEM certificate",
    "Could not set up secure connections",
    "The credentials contain characters that cannot be sent",
    "Invalid HTTP method",
    "Invalid request",
    "The server certificate changed during sign-in",
    "The server did not accept the credentials",
    "The server did not answer in time",
    "Could not connect to the server",
    "Could not send the request",
    "The connection to the server failed",
    "Invalid REST resource path",
    "Could not encode the request",
    "Blocked a request outside the read-only allowlist",
    // Token, Windows and Kerberos sign-in.
    "No personal access token is saved for this server",
    "Windows sign-in is not supported on this platform",
    "The server did not prove its identity at Windows sign-in",
    "The server sent an invalid Windows sign-in challenge",
    "The server offers only NTLM for Windows sign-in",
    "Windows sign-in failed",
    "Kerberos sign-in failed",
    "Kerberos sign-in did not authenticate the server",
    // Entra ID sign-in.
    "Entra ID sign-in is for Azure DevOps Services over HTTPS only",
    "No Entra ID sign-in is saved for this connection",
    "No Entra ID access token is available",
    "Microsoft Entra ID signed you in but gave no refresh token",
    "Could not start the browser sign-in",
    "The browser sign-in stopped unexpectedly",
    "Sign in with Microsoft to continue",
    "To sign in to Azure DevOps with Microsoft Entra ID",
    "Could not listen on this computer for the browser sign-in",
    "The browser sign-in was not finished in time",
    "The browser sign-in came back without a valid answer",
    "Blocked a sign-in request outside the Microsoft identity allowlist",
    "Could not set up secure connections to the Microsoft sign-in service",
    "Entra sign-in needs a work or school account",
    "Your directory blocks device code sign-in",
    "Invalid sign-in endpoint",
    "Invalid sign-in redirect address",
    "The Entra ID sign-in has expired or is no longer valid",
    "The Entra ID sign-in was declined",
    "The sign-in code expired before the sign-in was finished",
    "Microsoft Entra ID did not recognise the sign-in code",
    "Microsoft Entra ID refused adomap's app registration",
    "Microsoft Entra ID refused the Azure DevOps permission",
    "The Microsoft sign-in service is unavailable",
    "Microsoft Entra ID refused the sign-in",
    "The Microsoft sign-in service gave an unexpected answer",
    "The Microsoft sign-in service gave an answer adomap could not read",
    "The Microsoft sign-in service gave an unexpected sign-in address",
    "The Microsoft sign-in service gave an unexpected sign-in code",
];
/// Media types written as they are; any other is `<other>`.
const MEDIA_TYPES: [&str; 7] = [
    "application/json",
    "application/problem+json",
    "application/xml",
    "application/octet-stream",
    "text/html",
    "text/plain",
    "text/xml",
];
/// Longest rate-limit value written.
const MAX_RATE_VALUE: usize = 20;
/// The fixed messages of `request::network_error` and the failure kind each one names.
const NETWORK_KINDS: [(&str, &str); 4] = [
    ("The server did not answer in time", "timeout"),
    ("Could not connect to the server", "connect"),
    ("Could not send the request", "send"),
    ("The connection to the server failed", "broken"),
];
/// The TLS reasons of `http::tls_reason` and the kind each one names.
const TLS_KINDS: [(&str, &str); 12] = [
    ("not issued by a trusted authority", "unknown_issuer"),
    ("certificate has expired", "expired"),
    ("certificate is not valid yet", "not_valid_yet"),
    ("does not match the server name", "name_mismatch"),
    ("certificate has been revoked", "revoked"),
    ("not meant for a server", "invalid_purpose"),
    ("certificate was rejected", "bad_certificate"),
    ("server sent no certificate", "no_certificate"),
    ("server ended the handshake", "alert"),
    ("no TLS version or cipher", "incompatible"),
    ("did not answer with TLS", "not_tls"),
    ("TLS handshake failed", "handshake"),
];

/// Whether diagnose mode is on right now.
type Enabled = Box<dyn Fn() -> bool + Send + Sync>;

/// The session's trace file and the switch that turns it on.
pub struct Tracer {
    dir: PathBuf,
    file_name: String,
    enabled: Enabled,
    start: Instant,
    file: Mutex<Option<fs::File>>,
}

/// What the path templates need from the target, decoded: the segments of the collection
/// root (a virtual directory first, if any), the project name, and the team names (the
/// target's team and lane teams). Compared ignoring ASCII case.
#[derive(Debug, Clone, Default)]
pub struct Names {
    prefix: Vec<String>,
    project: Option<String>,
    teams: Vec<String>,
}

impl Names {
    pub fn new(roots: &Roots, target: &Target) -> Self {
        let segments = |u: &Url| -> Vec<String> {
            u.path_segments()
                .into_iter()
                .flatten()
                .filter(|s| !s.is_empty())
                .map(decode)
                .collect()
        };
        Names {
            prefix: segments(roots.collection()),
            project: roots
                .scope(&Scope::Project)
                .ok()
                .and_then(|u| segments(&u).last().cloned()),
            teams: std::iter::once(&target.team)
                .chain(&target.lane_teams)
                .map(|t| t.trim().to_string())
                .filter(|t| !t.is_empty())
                .collect(),
        }
    }

    /// The hint of a collection, project or team name, if `name` (decoded) is one.
    fn known(&self, name: &str) -> Option<String> {
        let same = |s: &String| s.eq_ignore_ascii_case(name);
        if self.project.as_ref().is_some_and(same) {
            Some(hint("project", name))
        } else if self.teams.iter().any(same) {
            Some(hint("team", name))
        } else if self.prefix.last().is_some_and(same) {
            Some(hint("collection", name))
        } else {
            None
        }
    }
}

static TRACER: OnceLock<Arc<Tracer>> = OnceLock::new();

/// Sets the session's tracer. Later calls are ignored.
pub fn install(tracer: Tracer) {
    let _ = TRACER.set(Arc::new(tracer));
}

/// The session's tracer, if one is installed and diagnose mode is on.
pub fn active() -> Option<Arc<Tracer>> {
    TRACER.get().filter(|t| (t.enabled)()).cloned()
}

/// The request an event is about.
pub struct Request<'a> {
    pub method: &'a str,
    pub url: &'a Url,
    pub names: &'a Names,
}

/// One response, as the transport received it.
pub struct Exchange<'a> {
    /// 0 for the first request, then one per answered challenge.
    pub round: usize,
    /// From sending this round's request to the end of its response.
    pub duration: Duration,
    pub status: u16,
    pub headers: &'a HeaderMap,
    /// `None` when the body was not read (rejected before it, or reading it failed).
    pub body: Option<&'a [u8]>,
    /// Why the response was not used, if it was not.
    pub error: Option<&'a AppError>,
}

impl Tracer {
    /// `data_dir`: the app data directory. `enabled`: whether diagnose mode is on, asked
    /// each time a transport is built.
    pub fn new(data_dir: &Path, enabled: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        let started = crate::services::unix_now();
        Tracer {
            dir: data_dir.join(DIR),
            file_name: format!("trace-{started:012}-{}.log", std::process::id()),
            enabled: Box::new(enabled),
            start: Instant::now(),
            file: Mutex::new(None),
        }
    }

    /// The session's trace file (it exists once an event was traced).
    pub fn path(&self) -> PathBuf {
        self.dir.join(&self.file_name)
    }

    /// Writes one exchange. `sent`: every credential sent and challenge received so far for
    /// this request.
    pub fn record(&self, request: &Request<'_>, exchange: &Exchange<'_>, sent: &[Secret]) {
        let event = exchange_event(self.elapsed(), request, exchange);
        self.write(event, sent);
    }

    /// Writes a request that got no usable response. `duration`: from sending this round's
    /// request to the failure, `None` when the failure is not the send's. `sent`: as for
    /// `record`.
    pub fn record_error(
        &self,
        request: &Request<'_>,
        round: usize,
        duration: Option<Duration>,
        err: &AppError,
        sent: &[Secret],
    ) {
        let mut event = request_fields("error", self.elapsed(), request);
        event.insert("round".into(), json!(round));
        if let Some(d) = duration {
            event.insert("ms".into(), json!(millis(d)));
        }
        event.insert("error".into(), error_value(err));
        self.write(Value::Object(event), sent);
    }

    /// Writes a wait of `request::execute` after a response with `status` (already written):
    /// a throttled answer before attempt `retry`, or a pause after a delayed `2xx` (`None`).
    pub fn record_wait(
        &self,
        request: &Request<'_>,
        status: u16,
        wait: Duration,
        retry: Option<usize>,
        sent: &[Secret],
    ) {
        let mut event = request_fields("wait", self.elapsed(), request);
        event.insert("status".into(), json!(status));
        event.insert("wait_s".into(), json!(round3(wait.as_secs_f64())));
        let kind = if retry.is_some() {
            "throttled"
        } else {
            "paced"
        };
        event.insert("kind".into(), json!(kind));
        if let Some(n) = retry {
            event.insert("attempt".into(), json!(n));
        }
        self.write(Value::Object(event), sent);
    }

    fn elapsed(&self) -> f64 {
        round3(self.start.elapsed().as_secs_f64())
    }

    /// Appends `event` as one line, after the last guard. A trace failure never fails the
    /// request: it is dropped.
    fn write(&self, mut event: Value, sent: &[Secret]) {
        unsent(&mut event, sent);
        let Ok(mut line) = serde_json::to_string(&event) else {
            return;
        };
        line.push('\n');
        let mut guard = self.file.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            *guard = self.open().ok();
        }
        if let Some(file) = guard.as_mut() {
            let _ = file.write_all(line.as_bytes());
        }
    }

    /// Creates the session's file (owner-only on Unix), after deleting the oldest ones.
    fn open(&self) -> std::io::Result<fs::File> {
        fs::create_dir_all(&self.dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o700))?;
        }
        self.prune();
        let mut opts = fs::OpenOptions::new();
        opts.append(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(self.path())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // `mode` is masked by the umask, and does not apply to an existing file.
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        let header = json!({ "adomap": env!("CARGO_PKG_VERSION"), "trace_format": TRACE_FORMAT });
        writeln!(file, "{header}")?;
        Ok(file)
    }

    /// Deletes the oldest trace files so that, with this session's, at most `KEEP` remain.
    fn prune(&self) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        let mut old: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("trace-") && n.ends_with(".log"))
                    && *p != self.path()
            })
            .collect();
        // Names start with the zero-padded start time: name order is age order.
        old.sort();
        let excess = old.len().saturating_sub(KEEP - 1);
        for path in &old[..excess] {
            let _ = fs::remove_file(path);
        }
    }
}

/// `{label: len 12, space, non-ascii, symbol}`: what a name looks like, not what it is.
fn hint(label: &str, name: &str) -> String {
    let mut out = format!("{{{label}: len {}", name.chars().count());
    if name.contains(char::is_whitespace) {
        out.push_str(", space");
    }
    if !name.is_ascii() {
        out.push_str(", non-ascii");
    }
    if name
        .chars()
        .any(|c| c.is_ascii() && !c.is_ascii_alphanumeric() && !matches!(c, ' ' | '-' | '_' | '.'))
    {
        out.push_str(", symbol");
    }
    out.push('}');
    out
}

/// The path of `url` as a template, and whether it is outside the collection root.
/// Segments are compared decoded and ignoring ASCII case. A known name (collection, project,
/// team) is always its hint, before any vocabulary word; after a `NAME_AFTER` word comes a
/// hint (or `{id}`); a number stays only after an `ID_AFTER` word.
fn template(url: &Url, names: &Names) -> (String, bool) {
    let segments: Vec<String> = url
        .path_segments()
        .into_iter()
        .flatten()
        .map(decode)
        .collect();
    let mut out: Vec<String> = Vec::new();
    let n = names.prefix.len();
    let under_root = segments.len() >= n
        && segments[..n]
            .iter()
            .zip(&names.prefix)
            .all(|(a, b)| a.eq_ignore_ascii_case(b));
    let mut rest: &[String] = &segments;
    if under_root {
        for (i, s) in segments[..n].iter().enumerate() {
            let label = if i + 1 == n { "collection" } else { "base" };
            out.push(hint(label, s));
        }
        rest = &segments[n..];
        let project = names.project.as_deref();
        if let Some(first) = rest
            .first()
            .filter(|f| project.is_some_and(|p| f.eq_ignore_ascii_case(p)))
        {
            out.push(hint("project", first));
            rest = &rest[1..];
            if let Some(team) = rest
                .first()
                .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("_apis"))
            {
                out.push(hint("team", team));
                rest = &rest[1..];
            }
        }
    }
    let mut previous: Option<&str> = None;
    for s in rest {
        let after = |words: &[&str]| previous.is_some_and(|w| words.contains(&w));
        let known = names.known(s);
        let word = vocabulary(s).filter(|_| known.is_none() && !after(&NAME_AFTER));
        out.push(if s.is_empty() {
            String::new()
        } else if let Some(hint) = known {
            hint
        } else if let Some(w) = word {
            w.to_string()
        } else if is_guid(s) {
            "{id}".into()
        } else if after(&ID_AFTER) && s.len() <= 12 && s.bytes().all(|b| b.is_ascii_digit()) {
            s.clone()
        } else {
            hint("name", s)
        });
        previous = word;
    }
    (format!("/{}", out.join("/")), !under_root)
}

/// The `VOCABULARY` word `segment` is, ignoring ASCII case.
fn vocabulary(segment: &str) -> Option<&'static str> {
    VOCABULARY
        .iter()
        .find(|w| w.eq_ignore_ascii_case(segment))
        .copied()
}

fn is_guid(s: &str) -> bool {
    let s = s.trim_start_matches('{').trim_end_matches('}');
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| match i {
            8 | 13 | 18 | 23 => b == b'-',
            _ => b.is_ascii_hexdigit(),
        })
}

/// A short token (`7.1`, `100`, `relations`, `2026-01-05T00:00:00Z`): written as is.
fn is_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_TOKEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b':' | b'-' | b'_' | b'+'))
}

/// A query key the trace may name: ASCII letters, digits, `$`, `-`, `_`.
fn is_query_key(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_TOKEN
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'$' | b'-' | b'_'))
}

/// The query: the values of `KEPT_QUERY` keys, the length of `COUNTED_QUERY` lists, other
/// keys with `<value>`; keys of another shape counted.
fn query(url: &Url) -> (Map<String, Value>, usize) {
    let mut kept = Map::new();
    let mut other = 0;
    for (key, value) in url.query_pairs() {
        if !is_query_key(&key) {
            other += 1;
            continue;
        }
        let written = if KEPT_QUERY.contains(&key.as_ref()) && is_token(&value) {
            json!(value)
        } else if COUNTED_QUERY.contains(&key.as_ref()) {
            json!(value.split(',').filter(|v| !v.is_empty()).count())
        } else {
            json!("<value>")
        };
        kept.insert(key.into_owned(), written);
    }
    (kept, other)
}

/// The fields every event about a request has.
fn request_fields(kind: &str, elapsed: f64, request: &Request<'_>) -> Map<String, Value> {
    let (path, outside_root) = template(request.url, request.names);
    let (kept, other) = query(request.url);
    let mut event = Map::new();
    event.insert("ev".into(), json!(kind));
    event.insert("t".into(), json!(elapsed));
    let method = if request.method.bytes().all(|b| b.is_ascii_uppercase()) {
        request.method
    } else {
        "<value>"
    };
    event.insert("method".into(), json!(method));
    event.insert("path".into(), json!(path));
    if outside_root {
        event.insert("outside_root".into(), json!(true));
    }
    if !kept.is_empty() {
        event.insert("query".into(), Value::Object(kept));
    }
    if other > 0 {
        event.insert("other_query_keys".into(), json!(other));
    }
    event
}

fn exchange_event(elapsed: f64, request: &Request<'_>, x: &Exchange<'_>) -> Value {
    let mut event = request_fields("exchange", elapsed, request);
    event.insert("round".into(), json!(x.round));
    event.insert("ms".into(), json!(millis(x.duration)));
    event.insert("status".into(), json!(x.status));
    header_fields(x.headers, request.url, x.status, &mut event);
    match x.body {
        Some(body) => {
            event.insert("body_bytes".into(), json!(body.len()));
            if x.status >= 400 {
                let (code, type_key) = error_body(body);
                if let Some(code) = code {
                    event.insert("error_code".into(), json!(code));
                }
                if let Some(type_key) = type_key {
                    event.insert("type_key".into(), json!(type_key));
                }
            }
        }
        None => {
            event.insert("body_read".into(), json!(false));
        }
    }
    if let Some(err) = x.error {
        event.insert("error".into(), error_value(err));
    }
    Value::Object(event)
}

/// The response headers the trace keeps, each checked, into `event`.
fn header_fields(headers: &HeaderMap, url: &Url, status: u16, event: &mut Map<String, Value>) {
    let text = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .map(str::trim)
    };
    let checked = |value: Option<&str>, ok: fn(&str) -> bool| match value {
        Some(v) if ok(v) => json!(v),
        _ => json!("<value>"),
    };
    if headers.contains_key("content-type") {
        let media = text("content-type")
            .and_then(|ct| ct.split(';').next())
            .map(|m| m.trim().to_ascii_lowercase());
        let media = MEDIA_TYPES
            .iter()
            .find(|m| media.as_deref() == Some(**m))
            .map_or("<other>", |m| m);
        event.insert("content_type".into(), json!(media));
    }
    for (name, key) in CHALLENGE_HEADERS {
        let schemes: Vec<String> = headers
            .get_all(name)
            .iter()
            .flat_map(|v| challenge_schemes(v.as_bytes()))
            .collect();
        if !schemes.is_empty() {
            event.insert(key.into(), json!(schemes));
        }
    }
    if headers.contains_key("retry-after") {
        let ok =
            |v: &str| (v.len() <= 10 && v.bytes().all(|b| b.is_ascii_digit())) || is_http_date(v);
        event.insert(
            "retry_after".into(),
            checked(text("retry-after").filter(|v| !v.is_empty()), ok),
        );
    }
    let mut rate = Map::new();
    for (name, key) in RATE_HEADERS {
        if headers.contains_key(name) {
            let ok = if key == "resource" {
                is_rate_resource
            } else {
                is_rate_number
            };
            rate.insert(key.into(), checked(text(name), ok));
        }
    }
    if !rate.is_empty() {
        event.insert("ratelimit".into(), Value::Object(rate));
    }
    for (name, key) in ID_HEADERS {
        if headers.contains_key(name) {
            event.insert(key.into(), checked(text(name), is_guid));
        }
    }
    if (300..400).contains(&status) && headers.contains_key("location") {
        event.insert("location".into(), location(url, text("location")));
    }
}

/// `Wed, 21 Oct 2026 07:28:00 GMT`.
fn is_http_date(s: &str) -> bool {
    let b = s.as_bytes();
    let alpha = |r: std::ops::Range<usize>| {
        b.get(r)
            .is_some_and(|x| x.iter().all(u8::is_ascii_alphabetic))
    };
    let digits =
        |r: std::ops::Range<usize>| b.get(r).is_some_and(|x| x.iter().all(u8::is_ascii_digit));
    b.len() == 29
        && alpha(0..3)
        && &b[3..5] == b", "
        && digits(5..7)
        && b[7] == b' '
        && alpha(8..11)
        && b[11] == b' '
        && digits(12..16)
        && b[16] == b' '
        && digits(17..19)
        && b[19] == b':'
        && digits(20..22)
        && b[22] == b':'
        && digits(23..25)
        && &b[25..] == b" GMT"
}

/// A redirect's target: whether it stays on the request's host, and its scheme. Never the
/// host, the path or the query.
fn location(url: &Url, value: Option<&str>) -> Value {
    let Some(target) = value.and_then(|v| url.join(v).ok()) else {
        return json!("<value>");
    };
    let scheme = match target.scheme() {
        s @ ("http" | "https") => s,
        _ => "<other>",
    };
    let same_host = target.host_str() == url.host_str()
        && target.port_or_known_default() == url.port_or_known_default();
    json!({ "same_host": same_host, "scheme": scheme })
}

/// `X-RateLimit-Resource`: upper-case letters, digits and `/` (`ATCPU`).
fn is_rate_resource(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= MAX_TOKEN
        && s.bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'/')
}

/// The other `X-RateLimit-*` values: a decimal number (`0.5`, `150`, `1767225600`).
fn is_rate_number(s: &str) -> bool {
    let mut parts = s.splitn(2, '.');
    let whole = parts.next().unwrap_or("");
    let digits = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    s.len() <= MAX_RATE_VALUE && digits(whole) && parts.next().is_none_or(digits)
}

/// The scheme of each challenge in a `*-Authenticate` value (`Negotiate <token>, NTLM`): a
/// known scheme name, or `<other>`. Parameters (`realm="a, b"`) are skipped; commas inside
/// quotes do not split.
fn challenge_schemes(value: &[u8]) -> Vec<String> {
    let text = String::from_utf8_lossy(value);
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut quoted = false;
    for c in text.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                current.push(c);
            }
            ',' if !quoted => parts.push(std::mem::take(&mut current)),
            _ => current.push(c),
        }
    }
    parts.push(current);
    parts
        .iter()
        .filter_map(|c| {
            let first = c.split_whitespace().next()?;
            if first.contains(['=', '"']) {
                return None;
            }
            Some(
                SCHEMES
                    .iter()
                    .find(|s| s.eq_ignore_ascii_case(first))
                    .map_or("<other>", |s| s)
                    .to_string(),
            )
        })
        .collect()
}

/// The server error code and `typeKey` of an Azure DevOps error body, each only when it
/// has its expected shape. Nothing else of the body.
fn error_body(body: &[u8]) -> (Option<String>, Option<String>) {
    // Some Azure DevOps error bodies start with a UTF-8 byte order mark.
    let json = body.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(body);
    let Ok(value) = serde_json::from_slice::<Value>(json) else {
        return (None, None);
    };
    let code = value
        .get("message")
        .and_then(Value::as_str)
        .and_then(message_code)
        .map(str::to_string);
    let type_key = value
        .get("typeKey")
        .and_then(Value::as_str)
        .filter(|k| is_identifier(k) && k.ends_with("Exception"))
        .map(str::to_string);
    (code, type_key)
}

/// The `TF400813` or `VS800075` code a message starts with.
fn message_code(message: &str) -> Option<&str> {
    let code = message.trim_start().split([':', ' ']).next()?;
    let digits = code
        .strip_prefix("TF")
        .or_else(|| code.strip_prefix("VS"))?;
    (!digits.is_empty() && digits.len() <= 8 && digits.bytes().all(|b| b.is_ascii_digit()))
        .then_some(code)
}

/// `VssVersionOutOfRangeException`: ASCII letters, digits and `_`, a letter first.
fn is_identifier(s: &str) -> bool {
    s.len() <= MAX_TYPE_KEY
        && s.chars().next().is_some_and(|c| c.is_ascii_alphabetic())
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// `{code, message, failure}` of an app error: the code, the app's sentence (a
/// `FIXED_MESSAGES` entry), and the failure kind when the error names one.
fn error_value(err: &AppError) -> Value {
    let mut out = Map::new();
    out.insert("code".into(), json!(format!("{:?}", err.code)));
    out.insert(
        "message".into(),
        json!(fixed_message(&err.message).unwrap_or("<value>")),
    );
    if let Some(kind) = failure_kind(err) {
        out.insert("failure".into(), json!(kind));
    }
    Value::Object(out)
}

/// The `FIXED_MESSAGES` entry `message` starts with, the longest one. The read-only
/// allowlist's refusal names the method (`Blocked a GET request …`): its entry has none.
fn fixed_message(message: &str) -> Option<&'static str> {
    let message = message.trim();
    if message.starts_with("Blocked a ")
        && message.ends_with(" request outside the read-only allowlist.")
    {
        return Some("Blocked a request outside the read-only allowlist");
    }
    FIXED_MESSAGES
        .iter()
        .filter(|f| {
            message
                .strip_prefix(**f)
                .is_some_and(|rest| !rest.starts_with(|c: char| c.is_alphanumeric() || c == '\''))
        })
        .max_by_key(|f| f.len())
        .copied()
}

/// `timeout`, `connect`, `send`, `broken` for a network error; a TLS kind for a TLS error.
fn failure_kind(err: &AppError) -> Option<&'static str> {
    let table: &[(&str, &'static str)] = match err.code {
        ErrorCode::Network => &NETWORK_KINDS,
        ErrorCode::Tls => &TLS_KINDS,
        _ => return None,
    };
    table
        .iter()
        .find(|(phrase, _)| err.message.contains(phrase))
        .map(|(_, kind)| *kind)
}

/// `%XX` sequences decoded; invalid UTF-8 replaced.
fn decode(segment: &str) -> String {
    let value = segment.as_bytes();
    let hex = |b: u8| (b as char).to_digit(16);
    let mut out = Vec::with_capacity(value.len());
    let mut i = 0;
    while i < value.len() {
        if value[i] == b'%' {
            if let (Some(h), Some(l)) = (
                value.get(i + 1).copied().and_then(hex),
                value.get(i + 2).copied().and_then(hex),
            ) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(value[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn millis(d: Duration) -> u64 {
    u64::try_from(d.as_millis()).unwrap_or(u64::MAX)
}

fn round3(x: f64) -> f64 {
    (x * 1000.0).round() / 1000.0
}

/// Last guard: every string and key of `value` without any credential sent or challenge
/// received for the request.
fn unsent(value: &mut Value, sent: &[Secret]) {
    if sent.is_empty() {
        return;
    }
    let clean = |s: &str| scrub_sent(AppError::new(ErrorCode::Unexpected, s), sent).message;
    match value {
        Value::String(s) => *s = clean(s),
        Value::Array(items) => items.iter_mut().for_each(|v| unsent(v, sent)),
        Value::Object(map) => {
            *map = std::mem::take(map)
                .into_iter()
                .map(|(k, mut v)| {
                    unsent(&mut v, sent);
                    (clean(&k), v)
                })
                .collect();
        }
        _ => {}
    }
}

/// Test support: checks every line of a trace against the format. The first line is the
/// header; every event key is known, and every string has its key's shape (a hint, a
/// vocabulary word, a number, a token, a GUID, an HTTP date, a fixed word).
#[cfg(test)]
pub(crate) fn assert_schema(trace: &str) {
    let mut lines = trace.lines();
    let header: Value = serde_json::from_str(lines.next().expect("a header line")).unwrap();
    assert_eq!(
        header,
        json!({ "adomap": env!("CARGO_PKG_VERSION"), "trace_format": TRACE_FORMAT })
    );
    for (n, line) in lines.enumerate() {
        let event: Value = serde_json::from_str(line).unwrap();
        let Value::Object(map) = &event else {
            panic!("line {}: not an object", n + 2);
        };
        for (key, value) in map {
            assert!(schema_value(key, value), "line {}: {key}: {value}", n + 2);
        }
    }
}

#[cfg(test)]
fn schema_value(key: &str, value: &Value) -> bool {
    let s = value.as_str().unwrap_or("\u{0}");
    let words = |w: &[&str]| w.contains(&s);
    let or_value = |ok: bool| ok || s == "<value>";
    let all = |ok: &dyn Fn(&str, &Value) -> bool| match value {
        Value::Object(m) => m.iter().all(|(k, v)| ok(k, v)),
        Value::Array(a) => a.iter().all(|v| ok("", v)),
        _ => false,
    };
    match key {
        "ev" => words(&["exchange", "error", "wait"]),
        "t" | "ms" | "round" | "status" | "body_bytes" | "attempt" | "wait_s"
        | "other_query_keys" => value.is_number(),
        "outside_root" | "body_read" => value.is_boolean(),
        "method" => or_value(!s.is_empty() && s.bytes().all(|b| b.is_ascii_uppercase())),
        "path" => s.starts_with('/') && s[1..].split('/').all(is_template_segment),
        "query" => all(&|k, v| {
            is_query_key(k)
                && (v.is_number() || v.as_str().is_some_and(|s| is_token(s) || s == "<value>"))
        }),
        "content_type" => MEDIA_TYPES.contains(&s) || s == "<other>",
        "authenticate" | "proxy_authenticate" => all(&|_, v| {
            v.as_str()
                .is_some_and(|s| SCHEMES.contains(&s) || s == "<other>")
        }),
        "retry_after" => or_value(s.bytes().all(|b| b.is_ascii_digit()) || is_http_date(s)),
        "ratelimit" => all(&|k, v| {
            let ok = if k == "resource" {
                is_rate_resource
            } else {
                is_rate_number
            };
            RATE_HEADERS.iter().any(|(_, r)| *r == k)
                && v.as_str().is_some_and(|s| ok(s) || s == "<value>")
        }),
        "activity_id" | "e2e_id" | "process_id" => or_value(is_guid(s)),
        "error_code" => message_code(s) == Some(s),
        "type_key" => is_identifier(s) && s.ends_with("Exception"),
        "location" => all(&|k, v| match k {
            "same_host" => v.is_boolean(),
            "scheme" => v
                .as_str()
                .is_some_and(|s| ["http", "https", "<other>"].contains(&s)),
            _ => false,
        }),
        "error" => all(&|k, v| {
            let s = v.as_str().unwrap_or("\u{0}");
            match k {
                "code" => is_identifier(s),
                "message" => s == "<value>" || FIXED_MESSAGES.contains(&s),
                "failure" => NETWORK_KINDS.iter().chain(&TLS_KINDS).any(|(_, k)| *k == s),
                _ => false,
            }
        }),
        "kind" => words(&["throttled", "paced"]),
        _ => false,
    }
}

/// An empty segment, a vocabulary word, a number, `{id}` or a hint.
#[cfg(test)]
fn is_template_segment(s: &str) -> bool {
    let is_hint = || {
        let Some(inner) = s.strip_prefix('{').and_then(|s| s.strip_suffix('}')) else {
            return false;
        };
        let mut parts = inner.split(", ");
        let first = parts.next().unwrap_or("");
        let Some((label, len)) = first.split_once(": len ") else {
            return false;
        };
        ["base", "collection", "project", "team", "name"].contains(&label)
            && !len.is_empty()
            && len.bytes().all(|b| b.is_ascii_digit())
            && parts.all(|p| ["space", "non-ascii", "symbol"].contains(&p))
    };
    s.is_empty()
        || VOCABULARY.contains(&s)
        || s.bytes().all(|b| b.is_ascii_digit())
        || s == "{id}"
        || is_hint()
}

#[cfg(test)]
mod tests {
    use reqwest::header::HeaderValue;

    use super::*;
    use crate::domain::settings::Connection;

    const TOKEN: &str = "synthetic0trace0token";

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(*name, HeaderValue::from_str(value).unwrap());
        }
        map
    }

    /// `Default Collection` under `/tfs` on a synthetic host, project `Atlas Ünits`, team
    /// `Team A`, lane team `Lane B`.
    fn names() -> Names {
        let target = Target {
            connection: Connection {
                server_url: "https://tfs.example.test/tfs".into(),
                collection: "Default Collection".into(),
                ..Connection::default()
            },
            project: "Atlas Ünits".into(),
            team: "Team A".into(),
            lane_teams: vec!["Lane B".into()],
        };
        Names::new(&Roots::from_target(&target).unwrap(), &target)
    }

    fn event(url: &str, x: &Exchange<'_>) -> Value {
        let url = Url::parse(url).unwrap();
        let names = names();
        let request = Request {
            method: "GET",
            url: &url,
            names: &names,
        };
        exchange_event(0.0, &request, x)
    }

    fn exchange<'a>(status: u16, headers: &'a HeaderMap, body: &'a [u8]) -> Exchange<'a> {
        Exchange {
            round: 0,
            duration: Duration::from_millis(12),
            status,
            headers,
            body: Some(body),
            error: None,
        }
    }

    #[test]
    fn path_and_query_become_templates() {
        let names = names();
        let base = "https://tfs.example.test/tfs/Default%20Collection";
        let cases = [
            (
                "/Atlas%20%C3%9Cnits/Team%20A/_apis/work/teamsettings/iterations",
                "/{base: len 3}/{collection: len 18, space}/{project: len 11, space, non-ascii}/{team: len 6, space}/_apis/work/teamsettings/iterations",
            ),
            (
                "/Atlas%20%C3%9Cnits/_apis/wit/workitemtypes/User%20Story/states",
                "/{base: len 3}/{collection: len 18, space}/{project: len 11, space, non-ascii}/_apis/wit/workitemtypes/{name: len 10, space}/states",
            ),
            (
                "/_apis/projects/0f5a0000-0000-4000-8000-000000000001/teams/Lane%20B",
                "/{base: len 3}/{collection: len 18, space}/_apis/projects/{id}/teams/{team: len 6, space}",
            ),
            (
                "/_apis/ExtensionManagement/InstalledExtensions/Pub/ext/Data/Scopes/Default/Current/Collections/Fields/Documents/Secret%20Plan",
                "/{base: len 3}/{collection: len 18, space}/_apis/extensionmanagement/installedextensions/{name: len 3}/{name: len 3}/data/scopes/default/current/collections/{name: len 6}/documents/{name: len 11, space}",
            ),
            (
                "/_apis/wit/workitems/42/a%2Bb",
                "/{base: len 3}/{collection: len 18, space}/_apis/wit/workitems/42/{name: len 3, symbol}",
            ),
        ];
        for (path, expected) in cases {
            let url = Url::parse(&format!("{base}{path}")).unwrap();
            assert_eq!(template(&url, &names), (expected.to_string(), false));
        }
        let outside = Url::parse("https://tfs.example.test/other/Secret/_apis/wit").unwrap();
        assert_eq!(
            template(&outside, &names),
            ("/{name: len 5}/{name: len 6}/_apis/wit".to_string(), true)
        );

        let url = Url::parse(&format!(
            "{base}/_apis/wit/workitems?ids=1,2,3&fields=System.Title,System.State&api-version=7.1&$top=100&asOf=2026-01-05T00:00:00Z&$expand=a%20b&continuationToken=Secret%20Text&{TOKEN}=1&Secret%20Key=x"
        ))
        .unwrap();
        let (kept, other) = query(&url);
        assert_eq!(
            Value::Object(kept),
            json!({
                "ids": 3, "fields": 2, "api-version": "7.1", "$top": "100",
                "asOf": "2026-01-05T00:00:00Z", "$expand": "<value>",
                "continuationToken": "<value>", TOKEN: "<value>",
            })
        );
        assert_eq!(other, 1);
        // A query key shaped like a token reaches the event, and the last guard removes it.
        let request = Request {
            method: "GET",
            url: &url,
            names: &names,
        };
        let mut value = Value::Object(request_fields("error", 0.0, &request));
        unsent(&mut value, &[Secret::new(format!("Basic {TOKEN}"))]);
        assert!(!value.to_string().contains(TOKEN), "{value}");
    }

    /// Names made of digits or equal to a vocabulary word, and percent-encoding or case
    /// variants of the target's names, are hints; a number stays only in an id position.
    #[test]
    fn digit_and_vocabulary_names_are_hinted() {
        let target = Target {
            connection: Connection {
                server_url: "https://tfs.example.test".into(),
                collection: "100245".into(),
                ..Connection::default()
            },
            project: "2026".into(),
            team: "Current".into(),
            lane_teams: vec!["User".into()],
        };
        let digit_names = Names::new(&Roots::from_target(&target).unwrap(), &target);
        let base = "https://tfs.example.test/100245";
        let cases = [
            (
                "/2026/Current/_apis/work/teamsettings/iterations",
                "/{collection: len 6}/{project: len 4}/{team: len 7}/_apis/work/teamsettings/iterations",
            ),
            (
                "/_apis/projects/2026/teams/User",
                "/{collection: len 6}/_apis/projects/{project: len 4}/teams/{team: len 4}",
            ),
            (
                "/2026/_apis/wit/workitemtypes/31337/states",
                "/{collection: len 6}/{project: len 4}/_apis/wit/workitemtypes/{name: len 5}/states",
            ),
            (
                "/2026/_apis/wit/classificationnodes/iterations/2027",
                "/{collection: len 6}/{project: len 4}/_apis/wit/classificationnodes/iterations/{name: len 4}",
            ),
            (
                "/2026/_apis/wit/workitems/42",
                "/{collection: len 6}/{project: len 4}/_apis/wit/workitems/42",
            ),
            (
                "/_apis/projects/projects/teams",
                "/{collection: len 6}/_apis/projects/{name: len 8}/teams",
            ),
            (
                "/_apis/ExtensionManagement/InstalledExtensions/Pub/ext/Data/Scopes/Default/CURRENT/Collections/user/Documents/2028",
                "/{collection: len 6}/_apis/extensionmanagement/installedextensions/{name: len 3}/{name: len 3}/data/scopes/default/{team: len 7}/collections/{team: len 4}/documents/{name: len 4}",
            ),
        ];
        for (path, expected) in cases {
            let url = Url::parse(&format!("{base}{path}")).unwrap();
            let (written, outside) = template(&url, &digit_names);
            assert_eq!(written, expected);
            assert!(!outside);
            for digits in ["100245", "2026", "31337", "2027", "2028"] {
                assert!(!written.contains(digits), "{written}");
            }
        }
        // Percent-encoding and case variants of the collection and project segments.
        let url = Url::parse(
            "https://tfs.example.test/tfs/default%20COLLECTION/atlas%20%c3%9cnits/Team%20a/_apis/wit/fields",
        )
        .unwrap();
        assert_eq!(
            template(&url, &names()),
            (
                "/{base: len 3}/{collection: len 18, space}/{project: len 11, space, non-ascii}/{team: len 6, space}/_apis/wit/fields".to_string(),
                false
            )
        );
    }

    #[test]
    fn only_checked_header_values_are_kept() {
        let echoed = format!("Basic {TOKEN}");
        let map = headers(&[
            (
                "content-type",
                "application/json; charset=utf-8; api-version=7.1",
            ),
            ("www-authenticate", "Negotiate YIIsyntheticblob=="),
            (
                "www-authenticate",
                "NTLM TlRMTVNTUAAC, Basic realm=\"a, b\", Custom x",
            ),
            (
                "proxy-authenticate",
                "Bearer authorization_uri=\"https://login.example.test\"",
            ),
            ("retry-after", "Wed, 21 Oct 2026 07:28:00 GMT"),
            ("x-ratelimit-resource", "ATCPU/Synthetic"),
            ("x-ratelimit-delay", "0.5"),
            ("x-ratelimit-remaining", "an echo of free text"),
            ("activityid", "0f5a0000-0000-4000-8000-000000000001"),
            ("x-vss-e2eid", "not a guid"),
            ("set-cookie", "sessioncookie=abc; Path=/"),
            ("x-vss-userdata", "0000:Synthetic User"),
            ("x-tfs-serviceerror", "Synthetic%20text"),
            ("x-echo", &echoed),
            ("location", "https://elsewhere.example.test/x"),
        ]);
        let x = exchange(302, &map, b"<html><title>Synthetic Title</title></html>");
        let value = event(
            "https://tfs.example.test/tfs/Default%20Collection/_apis/projects",
            &x,
        );
        assert_eq!(value["content_type"], "application/json");
        assert_eq!(
            value["authenticate"],
            json!(["Negotiate", "NTLM", "Basic", "<other>"])
        );
        assert_eq!(value["proxy_authenticate"], json!(["Bearer"]));
        assert_eq!(value["retry_after"], "Wed, 21 Oct 2026 07:28:00 GMT");
        assert_eq!(
            value["ratelimit"],
            json!({ "resource": "<value>", "delay": "0.5", "remaining": "<value>" })
        );
        assert_eq!(value["activity_id"], "0f5a0000-0000-4000-8000-000000000001");
        assert_eq!(value["e2e_id"], "<value>");
        assert_eq!(
            value["location"],
            json!({ "same_host": false, "scheme": "https" })
        );
        assert_eq!(value["body_bytes"], 43);
        let text = value.to_string();
        for leak in [
            TOKEN,
            "YIIsynthetic",
            "TlRMTVNTUAAC",
            "sessioncookie",
            "Synthetic",
            "example.test",
            "realm",
            "utf-8",
        ] {
            assert!(!text.contains(leak), "{leak} in {text}");
        }
        // Seconds, and anything else.
        for (raw, written) in [("120", "120"), ("soon", "<value>"), ("", "<value>")] {
            let map = headers(&[("retry-after", raw)]);
            let value = event("https://tfs.example.test/x", &exchange(429, &map, b""));
            assert_eq!(value["retry_after"], written, "{raw}");
        }
        // Rate limits: numbers only, and an upper-case resource; media types from a list.
        let map = headers(&[
            ("x-ratelimit-resource", "ATCPU"),
            ("x-ratelimit-limit", "Synthetic"),
            ("x-ratelimit-reset", "1767225600"),
            ("x-ratelimit-delay", "1.2.3"),
            ("x-ratelimit-remaining", "-1"),
            ("content-type", "application/x-synthetic-name"),
        ]);
        let value = event("https://tfs.example.test/x", &exchange(200, &map, b""));
        assert_eq!(
            value["ratelimit"],
            json!({ "resource": "ATCPU", "limit": "<value>", "reset": "1767225600", "delay": "<value>", "remaining": "<value>" })
        );
        assert_eq!(value["content_type"], "<other>");
        assert_schema(&format!(
            "{}\n{text}",
            json!({ "adomap": env!("CARGO_PKG_VERSION"), "trace_format": TRACE_FORMAT })
        ));
    }

    #[test]
    fn error_responses_keep_only_the_code_and_type_key() {
        let map = HeaderMap::new();
        let url = "https://tfs.example.test/tfs/Default%20Collection/_apis/projects";
        let body = "\u{FEFF}{\"message\":\"VS800075: The project with id 'Secret Project' does not exist.\",\"typeKey\":\"ProjectDoesNotExistWithNameException\",\"errorCode\":0}";
        let value = event(url, &exchange(404, &map, body.as_bytes()));
        assert_eq!(value["error_code"], "VS800075");
        assert_eq!(value["type_key"], "ProjectDoesNotExistWithNameException");
        assert!(!value.to_string().contains("Secret"), "{value}");
        for (body, code, type_key) in [
            (
                r#"{"message":"TF400813: Not authorized.","typeKey":"a.b"}"#,
                json!("TF400813"),
                Value::Null,
            ),
            (
                r#"{"message":"Secret TF400813","typeKey":"Secret Plan"}"#,
                Value::Null,
                Value::Null,
            ),
            (
                r#"{"message":"TF4008130000: too long"}"#,
                Value::Null,
                Value::Null,
            ),
            (
                r#"{"typeKey":"SyntheticPersonName"}"#,
                Value::Null,
                Value::Null,
            ),
            (
                r#"{"typeKey":"VssServiceException"}"#,
                Value::Null,
                json!("VssServiceException"),
            ),
            ("TF400813: not JSON", Value::Null, Value::Null),
        ] {
            let value = event(url, &exchange(500, &map, body.as_bytes()));
            assert_eq!(value["error_code"], code, "{body}");
            assert_eq!(value["type_key"], type_key, "{body}");
        }
        // Not an error response: the body is not read for codes.
        let value = event(url, &exchange(200, &map, br#"{"message":"TF400813"}"#));
        assert_eq!(value["error_code"], Value::Null);

        // App errors: the code, the sentence before any detail, the failure kind.
        let cases = [
            (
                AppError::new(ErrorCode::Network, "Could not connect to the server (dns error: tfs.example.test)."),
                json!({ "code": "Network", "message": "Could not connect to the server", "failure": "connect" }),
            ),
            (
                AppError::new(ErrorCode::Network, "The server did not answer in time."),
                json!({ "code": "Network", "message": "The server did not answer in time", "failure": "timeout" }),
            ),
            (
                AppError::new(ErrorCode::Tls, "The secure connection to the server failed: the certificate has expired. Check the server address and the CA certificate setting."),
                json!({ "code": "Tls", "message": "The secure connection to the server failed", "failure": "expired" }),
            ),
            (
                AppError::new(ErrorCode::Auth, "Kerberos sign-in failed (HTTP/tfs.example.test@EXAMPLE.TEST not found)."),
                json!({ "code": "Auth", "message": "Kerberos sign-in failed" }),
            ),
            (
                AppError::new(ErrorCode::NoToken, "To sign in, open https://login.example.test and enter SYNTHCODE"),
                json!({ "code": "NoToken", "message": "<value>" }),
            ),
            // Only the app's known sentences: plain words from elsewhere are not written.
            (
                AppError::new(ErrorCode::NotFound, "Project Synthetic Secret not found."),
                json!({ "code": "NotFound", "message": "<value>" }),
            ),
            (
                AppError::new(ErrorCode::Auth, "Windows sign-in failedSynthetic."),
                json!({ "code": "Auth", "message": "<value>" }),
            ),
            (
                AppError::new(ErrorCode::Blocked, "Blocked a POST request outside the read-only allowlist."),
                json!({ "code": "Blocked", "message": "Blocked a request outside the read-only allowlist" }),
            ),
            (
                AppError::new(ErrorCode::Tls, "Could not set up secure connections to the Microsoft sign-in service."),
                json!({ "code": "Tls", "message": "Could not set up secure connections to the Microsoft sign-in service" }),
            ),
            (
                AppError::new(ErrorCode::NoToken, "To sign in to Azure DevOps with Microsoft Entra ID, open https://login.example.test/device and enter the code SYNTH123."),
                json!({ "code": "NoToken", "message": "To sign in to Azure DevOps with Microsoft Entra ID" }),
            ),
        ];
        for (err, expected) in cases {
            assert_eq!(error_value(&err), expected, "{}", err.message);
        }
    }

    #[test]
    fn one_private_file_per_session_and_old_ones_pruned() {
        let dir = tempfile::tempdir().unwrap();
        let traces = dir.path().join(DIR);
        fs::create_dir_all(&traces).unwrap();
        for i in 0..KEEP + 2 {
            fs::write(traces.join(format!("trace-{i:012}-1.log")), "old").unwrap();
        }
        let tracer = Tracer::new(dir.path(), || true);
        let url = Url::parse("https://h.example.test/c/_apis/x?api-version=7.1").unwrap();
        let names = Names::default();
        let request = Request {
            method: "GET",
            url: &url,
            names: &names,
        };
        let map = HeaderMap::new();
        for round in 0..2 {
            tracer.record(&request, &exchange(401, &map, b"").with_round(round), &[]);
        }
        let err = AppError::new(
            ErrorCode::Auth,
            "The server did not accept the credentials.",
        );
        tracer.record_error(&request, 1, None, &err, &[]);
        tracer.record_wait(&request, 429, Duration::from_millis(1500), Some(2), &[]);
        let text = fs::read_to_string(tracer.path()).unwrap();
        assert_schema(&text);
        assert_eq!(text.lines().count(), 5, "{text}");
        let mut names: Vec<String> = fs::read_dir(&traces)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names.len(), KEEP, "{names:?}");
        assert_eq!(names[0], format!("trace-{:012}-1.log", 3));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&traces), 0o700);
            assert_eq!(mode(&tracer.path()), 0o600);
        }
    }

    impl<'a> Exchange<'a> {
        fn with_round(mut self, round: usize) -> Self {
            self.round = round;
            self
        }
    }
}
