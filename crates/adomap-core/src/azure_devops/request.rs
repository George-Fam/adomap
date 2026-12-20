//! Request rules every `Transport` applies (security-sensitive). Kept here, once, so the
//! native transport (`adomap-app`, reqwest) and the browser transport (`adomap-wasm`, `fetch`)
//! cannot drift apart.
//!
//! - URLs: `Roots` from the `Target` (connection and project), `api_url`, `with_api_version`.
//! - Read-only allowlist: `check_allowed` only, and tested here. A transport sends only what
//!   an `AllowedRequest` holds, and `AllowedRequest::new` is the only way to build one: it runs
//!   `check_allowed` on the final URL (with `api-version`). Build one per URL, and send every
//!   auth round of that URL from it.
//! - Redirects: never followed, so a `3xx` cannot lead a request outside the allowlist. The
//!   native transport uses `reqwest::redirect::Policy::none()`; a browser `fetch` transport
//!   must set `redirect: "manual"` or `"error"`. `map_reply` turns a `3xx` into an error: an
//!   auth error when it carries `WWW-Authenticate` (Azure DevOps Services sends a missing or
//!   wrong token to sign-in with a `302`), a wrong-address error otherwise.
//! - `api-version`: `connection.api_version` (the default when empty), probing downward (7.1,
//!   7.0, 6.0, 5.0) when the server rejects it, decided once per transport (`ApiVersion`,
//!   `execute`). Each host gives only its authenticated send loop (`SendAuthenticated`), which
//!   receives an `AllowedRequest` built by `execute`; `get`, `post`, the allowlist check and
//!   the probe are here.
//! - Throttling (`super::throttle`): `execute` waits and sends again after a `429` (or a `503`
//!   with `Retry-After`); after a `2xx` that signals throttling it sends the collection's
//!   requests one at a time (`throttle::Gate`) and waits as asked, within bounds. The host gives
//!   the clock and the sleep (`SendAuthenticated::now_unix_ms`, `sleep`).
//! - Status mapping (`map_status`) and redaction (`redact`, `scrub_sent`, `network_error`):
//!   never let a token, an `Authorization` value or a URL with credentials reach an error message.
use std::future::Future;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use url::Url;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::{validate_segment, validate_server_url, Connection, Target};

use super::throttle::{self, Reply};
use super::transport::{MaybeSend, MaybeSync, PostEndpoint, Scope};

/// Known `api-version` values, highest first. The probe walks down this list.
const API_VERSIONS: [&str; 4] = ["7.1", "7.0", "6.0", "5.0"];

/// The addresses requests may go to, derived from the target.
#[derive(Debug, Clone)]
pub struct Roots {
    /// `{server}/{collection}/`
    collection: Url,
    /// `{server}/{collection}/{project}/`, `None` when no project is set.
    project: Option<Url>,
}

impl Roots {
    pub fn from_target(target: &Target) -> Result<Self, AppError> {
        let server =
            validate_server_url(&target.connection.server_url, target.connection.allow_http)?;
        let collection = validate_segment(&target.connection.collection, "collection")?;
        let server = Url::parse(&server)
            .map_err(|_| AppError::new(ErrorCode::InvalidInput, "Invalid server address."))?;
        let collection = child_dir(&server, &collection)?;
        let project = if target.project.trim().is_empty() {
            None
        } else {
            let project = validate_segment(&target.project, "project")?;
            Some(child_dir(&collection, &project)?)
        };
        Ok(Roots {
            collection,
            project,
        })
    }

    /// `{server}/{collection}/`: the origin and path prefix every request must stay under.
    pub fn collection(&self) -> &Url {
        &self.collection
    }

    fn project(&self) -> Result<&Url, AppError> {
        self.project
            .as_ref()
            .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "No project is set."))
    }

    /// Root URL of a `Scope`, ending with `/`.
    pub fn scope(&self, scope: &Scope) -> Result<Url, AppError> {
        match scope {
            Scope::Collection => Ok(self.collection.clone()),
            Scope::Project => Ok(self.project()?.clone()),
            Scope::Team(team) => {
                let team = validate_segment(team, "team")?;
                child_dir(self.project()?, &team)
            }
        }
    }

    /// Path of a `POST` target. Used both to build the URL and by the allowlist.
    pub fn post_path(&self, endpoint: PostEndpoint) -> Result<String, AppError> {
        let resource = match endpoint {
            PostEndpoint::Wiql => "_apis/wit/wiql",
            PostEndpoint::WorkItemsBatch => "_apis/wit/workitemsbatch",
        };
        Ok(format!("{}{resource}", self.project()?.path()))
    }
}

/// `base` + one percent-encoded segment + trailing slash. `base` may or may not end with `/`.
fn child_dir(base: &Url, segment: &str) -> Result<Url, AppError> {
    let mut url = base.clone();
    url.path_segments_mut()
        .map_err(|_| AppError::new(ErrorCode::InvalidInput, "Invalid server address."))?
        .pop_if_empty()
        .push(segment)
        .push("");
    Ok(url)
}

/// Whether a path could step out of its place once a server decodes it: a raw `\`, a `.`
/// or `..` segment, or a percent-encoded `/`, `\` or `.` (any case).
fn is_unsafe_path(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    lower.contains("%2f")
        || lower.contains("%5c")
        || lower.contains("%2e")
        || path.contains('\\')
        || path.split('/').any(|s| s == "." || s == "..")
}

/// `{root}_apis/{resource}?{query}`. `resource` is already percent-encoded by the caller.
pub fn api_url(root: &Url, resource: &str, query: &[(&str, &str)]) -> Result<Url, AppError> {
    if resource.is_empty()
        || resource.starts_with('/')
        || resource.contains(['?', '#'])
        || resource.chars().any(char::is_whitespace)
        || is_unsafe_path(resource)
    {
        return Err(AppError::new(
            ErrorCode::Unexpected,
            "Invalid REST resource path.",
        ));
    }
    let mut url = root
        .join(&format!("_apis/{resource}"))
        .map_err(|_| AppError::new(ErrorCode::Unexpected, "Invalid REST resource path."))?;
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    Ok(url)
}

/// `url` with `api-version` appended as the last query parameter.
pub fn with_api_version(url: &Url, version: &str) -> Url {
    let mut url = url.clone();
    url.query_pairs_mut().append_pair("api-version", version);
    url
}

/// The read-only allowlist. Every request goes through it.
///
/// - Same scheme, host and port as the server; no credentials or fragment in the URL.
/// - No encoded separator or dot, raw `\` or dot segment in the path.
/// - `GET` and `OPTIONS`: anything under `{server}/{collection}/`. This covers `adomap-cli`'s
///   read of the web extension's shared profiles in extension data (`extension_data`).
/// - `POST`: only the WIQL and `workitemsbatch` endpoints of the project.
/// - Anything else is refused.
///
/// `method` is the HTTP method token as sent (`"GET"`, `"POST"`, ...); the match is exact.
/// Transports reach it through `AllowedRequest::new`.
pub(crate) fn check_allowed(method: &str, url: &Url, roots: &Roots) -> Result<(), AppError> {
    let refused = || {
        AppError::new(
            ErrorCode::Blocked,
            format!("Blocked a {method} request outside the read-only allowlist."),
        )
    };
    let base = &roots.collection;
    if !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
        || url.scheme() != base.scheme()
        || url.host() != base.host()
        || url.port_or_known_default() != base.port_or_known_default()
    {
        return Err(refused());
    }
    let path = url.path();
    if is_unsafe_path(path) {
        return Err(refused());
    }
    let allowed = if method == "GET" || method == "OPTIONS" {
        // `Url` resolves `.`/`..` (also `%2e`) when parsing, so a prefix check is sound.
        path.starts_with(base.path())
    } else if method == "POST" {
        [PostEndpoint::Wiql, PostEndpoint::WorkItemsBatch]
            .into_iter()
            .filter_map(|e| roots.post_path(e).ok())
            .any(|p| p == path)
    } else {
        false
    };
    if allowed {
        Ok(())
    } else {
        Err(refused())
    }
}

/// A request that passed the read-only allowlist: the only thing a transport may send.
/// Method and URL are fixed at construction and cannot be changed afterwards.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AllowedRequest {
    method: &'static str,
    url: Url,
}

impl AllowedRequest {
    /// Runs `check_allowed`. `url` is the final URL, `api-version` included. Refused:
    /// `ErrorCode::Blocked`.
    pub fn new(method: &str, url: Url, roots: &Roots) -> Result<Self, AppError> {
        check_allowed(method, &url, roots)?;
        let method = match method {
            "GET" => "GET",
            "OPTIONS" => "OPTIONS",
            "POST" => "POST",
            // `check_allowed` admits no other method.
            other => {
                return Err(AppError::new(
                    ErrorCode::Blocked,
                    format!("Blocked a {other} request outside the read-only allowlist."),
                ))
            }
        };
        Ok(AllowedRequest { method, url })
    }

    /// `"GET"`, `"OPTIONS"` or `"POST"`.
    pub fn method(&self) -> &'static str {
        self.method
    }

    pub fn url(&self) -> &Url {
        &self.url
    }
}

fn parse_version(v: &str) -> Option<(u32, u32)> {
    let numeric = v.trim().split('-').next()?;
    let (major, minor) = numeric.split_once('.').unwrap_or((numeric, "0"));
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// The next lower known `api-version` after `current`, or `None` at the bottom.
pub fn next_version(current: &str) -> Option<&'static str> {
    let current = parse_version(current)?;
    API_VERSIONS
        .into_iter()
        .find(|v| parse_version(v).is_some_and(|v| v < current))
}

/// Whether the server rejected the `api-version` (400 with a version exception).
pub fn is_version_error(status: u16, body: &[u8]) -> bool {
    if status != 400 {
        return false;
    }
    let text = String::from_utf8_lossy(body);
    text.contains("VssVersionOutOfRangeException")
        || text.contains("VssInvalidPreviewVersionException")
        || (text.contains("API version") && text.contains("out of range"))
}

/// Whether a response that is not a version error shows the server accepted the
/// `api-version`: a 2xx from the API, or a 4xx the API itself answers (400, 403, 404, ...).
/// Not 203 (sign-in page), 401/407 (auth), 408/429 (may come before the version check),
/// redirects or 5xx.
pub fn proves_version(status: u16) -> bool {
    match status {
        203 | 401 | 407 | 408 | 429 => false,
        _ => is_success(status) || (400..500).contains(&status),
    }
}

/// The `api-version` of one transport: the configured one (`api_version_or_default`), until a
/// response proves which one the server accepts (`execute`). Decided once.
#[derive(Debug)]
pub struct ApiVersion {
    configured: String,
    decided: Mutex<Option<String>>,
}

impl ApiVersion {
    pub fn new(connection: &Connection) -> Self {
        ApiVersion {
            configured: connection.api_version_or_default(),
            decided: Mutex::new(None),
        }
    }

    /// The version the server accepted, once known.
    pub fn decided(&self) -> Option<String> {
        self.decided
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn decide(&self, version: &str) {
        let mut guard = self.decided.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            *guard = Some(version.to_string());
        }
    }
}

/// The host side of a transport: its roots, its `api-version` state, and one authenticated
/// request. The send loops of the hosts differ (handshake rounds and tracing on the desktop, a
/// fresh host token and one retry in the browser), so each host keeps its own.
pub trait SendAuthenticated: MaybeSend + MaybeSync {
    fn roots(&self) -> &Roots;

    fn api_version(&self) -> &ApiVersion;

    /// Sends `request` (`api-version` included) with `body`, answering auth challenges.
    /// `execute` builds the `AllowedRequest` (`AllowedRequest::new` runs the allowlist), so no
    /// host can send an unchecked request.
    /// Returns the first non-401 response: status, body and throttling headers
    /// (`throttle::RateHeaders::NAMES`). Every credential sent (and every token received) is
    /// added to `sent`, so `execute` can remove it from the error.
    fn send_authenticated(
        &self,
        request: &AllowedRequest,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
    ) -> impl Future<Output = Result<Reply, AppError>> + MaybeSend;

    /// Waits `duration` without blocking the runtime (the throttling waits of `execute`).
    fn sleep(&self, duration: Duration) -> impl Future<Output = ()> + MaybeSend;

    /// The current time, Unix milliseconds (`Retry-After` dates and the backoff jitter).
    fn now_unix_ms(&self) -> u64;

    /// The throttling state this host's requests share. Default: the collection's, one per
    /// collection URL in the process (`throttle::gate_for`).
    fn throttle_gate(&self) -> Arc<throttle::Gate> {
        throttle::gate_for(self.roots().collection().as_str())
    }

    /// Called before `execute` waits `wait` after a response with `status` to `request`: a
    /// throttled answer (`retry` is the attempt about to be sent) or a paced `2xx` (`retry`
    /// is `None`). For diagnostics only. Default: nothing.
    fn waiting(
        &self,
        request: &AllowedRequest,
        status: u16,
        wait: Duration,
        retry: Option<usize>,
        sent: &[Secret],
    ) {
        let _ = (request, status, wait, retry, sent);
    }

    /// Called when the allowlist refuses `method` `url` (`api-version` included), before
    /// anything is sent. `err` is the `Blocked` error `execute` returns. Default: nothing.
    fn refused(&self, method: &str, url: &Url, err: &AppError, sent: &[Secret]) {
        let _ = (method, url, err, sent);
    }
}

/// `Transport::get` of every host.
pub async fn get<S: SendAuthenticated>(
    host: &S,
    scope: &Scope,
    resource: &str,
    query: &[(&str, &str)],
) -> Result<Vec<u8>, AppError> {
    let root = host.roots().scope(scope)?;
    let url = api_url(&root, resource, query)?;
    execute(host, "GET", url, None).await
}

/// `Transport::post` of every host.
pub async fn post<S: SendAuthenticated>(
    host: &S,
    endpoint: PostEndpoint,
    body: &serde_json::Value,
) -> Result<Vec<u8>, AppError> {
    let mut url = host.roots().collection().clone();
    url.set_path(&host.roots().post_path(endpoint)?);
    let body = serde_json::to_vec(body)
        .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not encode the request."))?;
    execute(host, "POST", url, Some(&body)).await
}

/// Sends with the `api-version` probe. `url` has no `api-version` yet. Each URL goes through
/// `AllowedRequest::new` before the host sees it; a refusal is `ErrorCode::Blocked`. Every
/// credential sent is removed from the error, should the server echo it back.
pub async fn execute<S: SendAuthenticated>(
    host: &S,
    method: &str,
    url: Url,
    body: Option<&[u8]>,
) -> Result<Vec<u8>, AppError> {
    let mut sent = Vec::new();
    execute_probing(host, method, url, body, &mut sent)
        .await
        .map_err(|e| scrub_sent(e, &sent))
}

async fn execute_probing<S: SendAuthenticated>(
    host: &S,
    method: &str,
    url: Url,
    body: Option<&[u8]>,
    sent: &mut Vec<Secret>,
) -> Result<Vec<u8>, AppError> {
    let versions = host.api_version();
    let decided = versions.decided();
    let probing = decided.is_none();
    let mut version = decided.unwrap_or_else(|| versions.configured.clone());
    loop {
        let full = with_api_version(&url, &version);
        let allowed = match AllowedRequest::new(method, full.clone(), host.roots()) {
            Ok(allowed) => allowed,
            Err(err) => {
                host.refused(method, &full, &err, sent);
                return Err(err);
            }
        };
        let reply = send_throttled(host, &allowed, body, sent).await?;
        let status = reply.status;
        if is_version_error(status, &reply.body) {
            if probing {
                if let Some(lower) = next_version(&version) {
                    version = lower.to_string();
                    continue;
                }
            }
            return Err(AppError::new(
                ErrorCode::Unexpected,
                format!("The server does not accept REST API version {version} or any lower known version."),
            ));
        }
        if probing && proves_version(status) {
            versions.decide(&version);
        }
        return map_reply(reply);
    }
}

/// One request through the host's send loop, honouring throttling (`super::throttle`): after
/// a throttled answer, waits as asked (or a backoff) and sends again, up to
/// `throttle::MAX_ATTEMPTS` sends; then, or when the server asks for a wait over
/// `throttle::MAX_RETRY_WAIT`, fails with `throttle::throttled_error`. While the collection's
/// gate is serial, waits for its slot and its `not_before` instant before sending. A `2xx` that
/// signals throttling (`throttle::signalled`) makes the gate serial and sets that instant; a
/// `2xx` without a signal ends serial mode and pauses on a low `X-RateLimit-Remaining`
/// (`throttle::pace`).
async fn send_throttled<S: SendAuthenticated>(
    host: &S,
    allowed: &AllowedRequest,
    body: Option<&[u8]>,
    sent: &mut Vec<Secret>,
) -> Result<Reply, AppError> {
    let gate = host.throttle_gate();
    let mut slot = None;
    let mut attempt = 1;
    loop {
        if slot.is_none() {
            slot = take_slot(host, &gate, allowed, sent).await;
        }
        let reply = host.send_authenticated(allowed, body, sent).await?;
        let now = host.now_unix_ms();
        let asked = throttle::retry_after(reply.rate.retry_after.as_deref(), now);
        if !throttle::is_throttled(reply.status, asked) {
            if is_success(reply.status) {
                match throttle::signalled(&reply.rate, now) {
                    Some(wanted) => {
                        gate.throttled(wanted, now);
                    }
                    None => {
                        gate.clear();
                        if let Some(pause) = throttle::pace(&reply.rate) {
                            host.waiting(allowed, reply.status, pause, None, sent);
                            host.sleep(pause).await;
                        }
                    }
                }
            }
            drop(slot);
            return Ok(reply);
        }
        gate.enter_serial();
        let wait = asked.unwrap_or_else(|| throttle::backoff(attempt, now));
        if !throttle::retryable(allowed.method())
            || attempt >= throttle::MAX_ATTEMPTS
            || wait > throttle::MAX_RETRY_WAIT
        {
            return Err(throttle::throttled_error(wait));
        }
        attempt += 1;
        host.waiting(allowed, reply.status, wait, Some(attempt), sent);
        host.sleep(wait).await;
    }
}

/// The slot of `gate` while it is serial, once the request holding it is done and the gate's
/// `not_before` instant is past (that wait is told to `waiting` as a paced `200`); `None`
/// when the gate is (or becomes) normal.
async fn take_slot<'g, S: SendAuthenticated>(
    host: &S,
    gate: &'g throttle::Gate,
    allowed: &AllowedRequest,
    sent: &[Secret],
) -> Option<throttle::Slot<'g>> {
    while gate.is_serial() {
        if let Some((slot, wait)) = gate.try_take(host.now_unix_ms()) {
            if !wait.is_zero() {
                host.waiting(allowed, 200, wait, None, sent);
                host.sleep(wait).await;
            }
            return Some(slot);
        }
        host.sleep(throttle::SLOT_POLL).await;
    }
    None
}

/// How a send failed before any response, for `network_error`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NetworkFailure {
    /// No answer in time.
    Timeout,
    /// No connection to the server.
    Connect,
    /// The request could not be handed to the network.
    Send,
    /// The connection broke (while sending or reading the answer).
    Broken,
}

/// The error of a failed send, with `detail` (raw text of the cause, e.g. the innermost
/// error) redacted and shortened by `short_detail`. A timeout carries no detail.
pub fn network_error(failure: NetworkFailure, detail: &str) -> AppError {
    let message = match failure {
        NetworkFailure::Timeout => {
            return AppError::new(ErrorCode::Network, "The server did not answer in time.")
        }
        NetworkFailure::Connect => "Could not connect to the server.",
        NetworkFailure::Send => "Could not send the request.",
        NetworkFailure::Broken => "The connection to the server failed.",
    };
    AppError::new(ErrorCode::Network, with_detail(message, detail))
}

/// `message (detail)`, with `detail` redacted and shortened, before the final period of a
/// `message` that ends with one ("Could not connect to the server (detail)."); `message` alone
/// when the detail is empty.
pub fn with_detail(message: &str, detail: &str) -> String {
    let detail = short_detail(detail);
    // A detail that is itself a sentence would end in ".)." otherwise.
    let detail = detail.strip_suffix('.').unwrap_or(&detail).trim_end();
    if detail.is_empty() {
        return message.to_string();
    }
    match message.strip_suffix('.') {
        Some(sentence) => format!("{sentence} ({detail})."),
        None => format!("{message} ({detail})"),
    }
}

/// `text` redacted and cut to 200 characters, for an error message.
pub fn short_detail(text: &str) -> String {
    redact(text).chars().take(200).collect()
}

/// Removes credentials from text that may end up in an error message: the rest of the line
/// after an `Authorization` header name (also at the end of a longer key, `proxyAuthorization:`),
/// the whole credential after an auth scheme (`Basic`, `Bearer`, `Negotiate`, `NTLM`, any case,
/// after any white space or `%20`, `%09`, `%0A`, `%0D`, `+`, `%2B`, quoted or not), the value of a
/// `token`, `pat`, `password`, `secret`, `apikey`, `api_key` or `api-key` key (`key=value`,
/// `key: value`, `"key": "value"`, `key%3Dvalue`; also `accesstoken`, `client_secret`...), and
/// the user information of URLs. Shared cases and known limits:
/// `crates/adomap-core/testdata/redaction.json`.
pub fn redact(text: &str) -> String {
    redact_schemes(&redact_userinfo(text))
}

const MARK: &str = "<redacted>";
const SCHEMES: [&str; 4] = ["basic", "bearer", "negotiate", "ntlm"];
/// Encoded blanks that join a scheme to its credential (lower case).
const ENCODED_BLANKS: [&str; 6] = ["%20", "%09", "%0a", "%0d", "+", "%2b"];
/// Secret keys, and whether a longer key may end in one (`accesstoken`, but not `compat`).
const KEYS: [(&str, bool); 7] = [
    ("token", true),
    ("password", true),
    ("secret", true),
    ("apikey", true),
    ("api_key", true),
    ("api-key", true),
    ("pat", false),
];
/// Quotes before or after a key or a value, JSON-escaped too (`\"`).
const QUOTES: [char; 4] = ['"', '\'', '`', '\\'];
/// Quotes that end a value.
const CLOSE: [char; 3] = ['"', '\'', '`'];

/// End of the run of characters of `text` starting at `from` that `stop` does not match.
fn run_end(text: &str, from: usize, stop: impl Fn(char) -> bool) -> usize {
    text[from..].find(stop).map_or(text.len(), |e| from + e)
}

fn redact_userinfo(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("://") {
        let (head, tail) = rest.split_at(i + 3);
        out.push_str(head);
        // The authority ends at the path, query or fragment, a blank, a character a URL
        // cannot hold, or the next `://`. Not at `'` or `,`: user information may hold them.
        let mut end = run_end(tail, 0, |c| {
            matches!(c, '/' | '?' | '#' | '"' | '`' | '<' | '>') || c.is_whitespace()
        });
        if tail[..end].ends_with(':') && tail[end..].starts_with("//") {
            end -= 1;
        }
        let authority = &tail[..end];
        match authority.rfind('@') {
            Some(at) => {
                out.push_str(MARK);
                out.push_str(&authority[at..]);
            }
            None => out.push_str(authority),
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// Length of what joins a key to its value in `after` (lower case): `=`, `:`, `%3d` or `%3a`,
/// with quotes and white space around (`": "`). `None` when there is none.
fn key_separator(after: &str) -> Option<usize> {
    let a = after
        .trim_start_matches(QUOTES)
        .trim_start_matches(char::is_whitespace);
    let b = if a.starts_with([':', '=']) {
        &a[1..]
    } else if a.starts_with("%3a") || a.starts_with("%3d") {
        &a[3..]
    } else {
        return None;
    };
    let b = b
        .trim_start_matches(char::is_whitespace)
        .trim_start_matches(QUOTES);
    Some(after.len() - b.len())
}

/// Start and end of the credential after an auth scheme at `i`, if one is there. Everything
/// up to the next blank or quote is the credential, whatever it looks like; when encoded, also
/// up to the next query parameter.
fn credential(text: &str, lower: &str, i: usize) -> Option<(usize, usize)> {
    let rest = &lower[i..];
    let after = i + SCHEMES.iter().find(|s| rest.starts_with(**s))?.len();
    let blanks = &lower[after..];
    let (sep, encoded) = match ENCODED_BLANKS.iter().find(|b| blanks.starts_with(**b)) {
        Some(b) => (b.len(), true),
        None => (
            blanks.len() - blanks.trim_start_matches(char::is_whitespace).len(),
            false,
        ),
    };
    if sep == 0 {
        return None;
    }
    let value = &text[after + sep..];
    let start = text.len() - value.trim_start_matches(QUOTES).len();
    let end = value_run_end(text, lower, start, |c| {
        c.is_whitespace() || CLOSE.contains(&c) || (encoded && matches!(c, '&' | '#'))
    });
    Some((start, end))
}

/// Start of the value of a secret key at `i` (after its separator), if one is there.
fn key_value_start(text: &str, lower: &str, i: usize) -> Option<usize> {
    let boundary = !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric());
    let rest = &lower[i..];
    KEYS.iter().find_map(|(key, suffix)| {
        if !(rest.starts_with(key) && (boundary || *suffix)) {
            return None;
        }
        key_separator(&rest[key.len()..]).map(|sep| i + key.len() + sep)
    })
}

/// End of a value from `start`: the first character `stop` matches, or where a secret key or
/// an auth scheme starts, with its separator (values glued together, `a=1;password=2`).
/// What follows is then redacted by its own rule.
fn value_run_end(text: &str, lower: &str, start: usize, stop: impl Fn(char) -> bool) -> usize {
    let mut j = start;
    for c in text[start..].chars() {
        let scheme = || {
            SCHEMES.iter().any(|s| {
                let next = lower[j..].strip_prefix(s).unwrap_or("x");
                next.starts_with(char::is_whitespace)
                    || ENCODED_BLANKS.iter().any(|b| next.starts_with(b))
            }) && scheme_may_start(text, lower, j)
        };
        if stop(c) || key_value_start(text, lower, j).is_some() || scheme() {
            return j;
        }
        j += c.len_utf8();
    }
    text.len()
}

/// Whether an auth scheme may start at `i`: after a non-alphanumeric character or an encoded
/// blank.
fn scheme_may_start(text: &str, lower: &str, i: usize) -> bool {
    !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric())
        || ENCODED_BLANKS.iter().any(|b| lower[..i].ends_with(b))
}

/// End of the line from `from`. When the line ends with an auth scheme (`… Bearer`), the
/// credential on the next line goes too, and the rest of that line.
fn line_end(text: &str, lower: &str, mut from: usize) -> usize {
    loop {
        let end = run_end(text, from, |c| matches!(c, '\n' | '\r'));
        let line = lower[from..end].trim_end_matches(char::is_whitespace);
        let next = SCHEMES
            .iter()
            .find(|s| line.ends_with(**s))
            .map(|s| from + line.len() - s.len())
            .filter(|&at| scheme_may_start(text, lower, at))
            .and_then(|at| credential(text, lower, at))
            .map(|(_, e)| e);
        match next {
            Some(e) if e > end => from = e,
            _ => return end,
        }
    }
}

/// `end`, or the end of the line when the value from `start` holds the word `Authorization`
/// (a header inside the value: the rest of the line goes, as after the header name).
fn value_end(text: &str, lower: &str, start: usize, end: usize) -> usize {
    if lower[start..end].contains("authorization") {
        line_end(text, lower, end)
    } else {
        end
    }
}

fn redact_schemes(text: &str) -> String {
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let boundary = i == 0 || !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric());
        let rest = &lower[i..];
        const AUTHORIZATION: &str = "authorization";
        if rest.starts_with(AUTHORIZATION)
            && (boundary || key_separator(&rest[AUTHORIZATION.len()..]).is_some())
        {
            // Header name, in any form (`Authorization:`, `authorization_header=`, a JSON
            // key, prose): drop everything up to the end of the line.
            out.push_str("Authorization: ");
            out.push_str(MARK);
            i = line_end(text, &lower, i);
            continue;
        }
        if scheme_may_start(text, &lower, i) {
            if let Some((start, end)) = credential(text, &lower, i) {
                out.push_str(&text[i..start]);
                out.push_str(MARK);
                i = value_end(text, &lower, start, end);
                continue;
            }
        }
        if let Some(start) = key_value_start(text, &lower, i) {
            // A value that is itself a scheme and credential (`"token": "Bearer …"`) ends
            // with the credential.
            let (start, end) = credential(text, &lower, start).unwrap_or_else(|| {
                let end = value_run_end(text, &lower, start, |c| {
                    c.is_whitespace() || CLOSE.contains(&c) || matches!(c, '&' | '#')
                });
                (start, end)
            });
            out.push_str(&text[i..start]);
            out.push_str(MARK);
            i = value_end(text, &lower, start, end);
            continue;
        }
        let c = text[i..].chars().next().unwrap_or(' ');
        out.push(c);
        i += c.len_utf8();
    }
    out
}

/// The error of a redirect that carries `WWW-Authenticate`: Azure DevOps Services answers a
/// missing or wrong token with a `302` to its sign-in page, not a `401`.
pub fn sign_in_redirect_error() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "The token is missing, invalid or expired: the server answered with a redirect to sign-in.",
    )
}

/// Maps a final (non-401) reply to the body or an error: `map_status`, except that a `3xx`
/// with a `WWW-Authenticate` challenge is an auth error (`sign_in_redirect_error`). The
/// redirect is never followed either way.
pub fn map_reply(reply: Reply) -> Result<Vec<u8>, AppError> {
    if (300..400).contains(&reply.status) && reply.challenged {
        return Err(sign_in_redirect_error());
    }
    map_status(reply.status, reply.body)
}

/// Maps a final (non-401) response to the body or an error.
pub fn map_status(status: u16, body: Vec<u8>) -> Result<Vec<u8>, AppError> {
    let code = status;
    match status {
        // Azure DevOps answers an invalid PAT with 203 and a sign-in page in some setups.
        203 => Err(AppError::new(
            ErrorCode::Auth,
            "The server did not accept the credentials (sign-in page returned).",
        )),
        s if is_success(s) => Ok(body),
        401 => Err(AppError::new(
            ErrorCode::Auth,
            "The server did not accept the credentials.",
        )),
        403 => Err(AppError::new(
            ErrorCode::Forbidden,
            "Access denied: the account lacks permission for this project.",
        )),
        404 => Err(AppError::new(
            ErrorCode::NotFound,
            "Not found: check the server address, collection and project.",
        )),
        300..=399 => Err(AppError::new(
            ErrorCode::Unexpected,
            format!("The server answered with a redirect (HTTP {code}), which is not followed. Check the server address."),
        )),
        // The body's message (redacted) says why, e.g. TF400497 for a team without a backlog
        // iteration.
        500..=599 => Err(AppError::new(
            ErrorCode::Server,
            match server_message(&body) {
                Some(m) => format!("The server failed to answer (HTTP {code}): {m}"),
                None => format!("The server failed to answer (HTTP {code})."),
            },
        )),
        _ => {
            let message = server_message(&body);
            Err(AppError::new(
                ErrorCode::Unexpected,
                match message {
                    Some(m) => format!("The server refused the request (HTTP {code}): {m}"),
                    None => format!("The server refused the request (HTTP {code})."),
                },
            ))
        }
    }
}

/// 2xx.
fn is_success(status: u16) -> bool {
    (200..300).contains(&status)
}

/// The `message` of an Azure DevOps error body, redacted and shortened.
fn server_message(body: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let message = value.get("message")?.as_str()?;
    Some(redact(message).chars().take(300).collect())
}

/// The secret strings in an `Authorization` value that was sent: the whole value, the
/// credential after the scheme and, for `Basic`, the decoded `user:password` and the
/// password alone (a PAT); each also percent-encoded (upper and lower case hex, and a space
/// as `+`). A server may echo any of them back, bare in an error message or encoded in a URL
/// or header.
fn sent_secrets(header: &Secret) -> Vec<String> {
    let value = header.expose().trim();
    let mut out = vec![value.to_string()];
    if let Some((scheme, credential)) = value.split_once(' ') {
        let credential = credential.trim();
        out.push(credential.to_string());
        if scheme.eq_ignore_ascii_case("basic") {
            if let Some(decoded) = STANDARD
                .decode(credential)
                .ok()
                .and_then(|d| String::from_utf8(d).ok())
            {
                if let Some((_, password)) = decoded.split_once(':') {
                    out.push(password.to_string());
                }
                out.push(decoded);
            }
        }
    }
    let encoded: Vec<String> = out
        .iter()
        .flat_map(|s| {
            let upper = percent_encode(s, true);
            [upper.replace("%20", "+"), percent_encode(s, false), upper]
        })
        .collect();
    out.extend(encoded);
    out.retain(|s| !s.is_empty());
    // Longest first, so a value is not left half-replaced by a shorter one inside it.
    out.sort_by_key(|s| std::cmp::Reverse(s.len()));
    out.dedup();
    out
}

/// `s` percent-encoded: every byte but the unreserved characters, as `%XX`.
fn percent_encode(s: &str, upper: bool) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ if upper => format!("%{b:02X}"),
            _ => format!("%{b:02x}"),
        })
        .collect()
}

/// `err` with every sent secret removed from its message. `sent`: each `Authorization`
/// value sent for the request.
pub fn scrub_sent(mut err: AppError, sent: &[Secret]) -> AppError {
    for secret in sent.iter().flat_map(sent_secrets) {
        if err.message.contains(&secret) {
            err.message = err.message.replace(&secret, "<redacted>");
        }
    }
    err
}

#[cfg(test)]
mod tests {
    use super::*;

    use crate::domain::settings::Connection;

    fn target_at(server_url: &str, collection: &str, project: &str) -> Target {
        Target {
            connection: Connection {
                server_url: server_url.into(),
                collection: collection.into(),
                ..Connection::default()
            },
            project: project.into(),
            team: String::new(),
            lane_teams: Vec::new(),
        }
    }

    fn target() -> Target {
        target_at(
            "https://tfs.example.com/tfs",
            "Default Collection",
            "My Project",
        )
    }

    fn roots() -> Roots {
        Roots::from_target(&target()).unwrap()
    }

    fn url(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn urls_have_encoded_segments_and_api_version_last() {
        let r = roots();
        let get = api_url(
            &r.scope(&Scope::Project).unwrap(),
            "wit/workitemtypes",
            &[("$expand", "all & more")],
        )
        .unwrap();
        assert_eq!(
            with_api_version(&get, "7.1").as_str(),
            "https://tfs.example.com/tfs/Default%20Collection/My%20Project/_apis/wit/workitemtypes?%24expand=all+%26+more&api-version=7.1"
        );
        let team = api_url(
            &r.scope(&Scope::Team("Team A".into())).unwrap(),
            "work/teamsettings",
            &[],
        )
        .unwrap();
        assert_eq!(
            with_api_version(&team, "7.0").as_str(),
            "https://tfs.example.com/tfs/Default%20Collection/My%20Project/Team%20A/_apis/work/teamsettings?api-version=7.0"
        );
        let coll = api_url(&r.scope(&Scope::Collection).unwrap(), "projects", &[]).unwrap();
        assert_eq!(
            coll.as_str(),
            "https://tfs.example.com/tfs/Default%20Collection/_apis/projects"
        );
        assert_eq!(
            r.post_path(PostEndpoint::Wiql).unwrap(),
            "/tfs/Default%20Collection/My%20Project/_apis/wit/wiql"
        );
        // Server at the root, trailing slash.
        let root_target = target_at(
            "https://tfs.example.com/",
            "DefaultCollection",
            "My Project",
        );
        let r = Roots::from_target(&root_target).unwrap();
        assert_eq!(
            r.collection.as_str(),
            "https://tfs.example.com/DefaultCollection/"
        );
        for bad in [
            "/wit",
            "wit?x=1",
            "wit#f",
            "",
            "a b",
            "wit%2fx",
            "wit%2Fx",
            "wit%5cx",
            "wit%5Cx",
            "wit/%2e%2e/x",
            "wit/%2E%2e/x",
            "wit/a%2Eb",
            "wit\\x",
            "wit/../x",
            "../x",
            "wit/..",
            "wit/./x",
        ] {
            assert!(api_url(&r.collection, bad, &[]).is_err(), "{bad}");
        }
        assert!(api_url(&r.collection, "wit/workitemtypes/Type.A%20B/states", &[]).is_ok());
        assert!(r.scope(&Scope::Team("a/b".into())).is_err());
    }

    #[test]
    fn allowlist() {
        let r = roots();
        let base = "https://tfs.example.com/tfs/Default%20Collection";
        let ok = |m: &str, u: &str| match check_allowed(m, &url(u), &r) {
            Ok(()) => true,
            Err(e) => {
                assert_eq!(e.code, ErrorCode::Blocked, "{u}");
                false
            }
        };
        assert!(ok("GET", &format!("{base}/_apis/projects?api-version=7.1")));
        // Project list, process and teams (`discovery::list_projects`, `list_teams`).
        let id = "00000000-0000-4000-8000-000000000001";
        for res in [
            "projects?%24top=100&%24skip=0",
            &format!("projects/{id}?includeCapabilities=true"),
            &format!("projects/{id}/teams?%24top=100&%24skip=0"),
        ] {
            assert!(ok("GET", &format!("{base}/_apis/{res}")), "{res}");
            assert!(!ok("POST", &format!("{base}/_apis/{res}")), "{res}");
            assert!(!ok("PATCH", &format!("{base}/_apis/{res}")), "{res}");
        }
        // Team settings (`fetch`, a named team; the route without a team segment is a GET too).
        for res in [
            "My%20Project/Team%20A/_apis/work/teamsettings/iterations",
            "My%20Project/Team%20A/_apis/work/teamsettings/teamfieldvalues",
            "My%20Project/_apis/work/teamsettings/iterations?api-version=7.1",
            "My%20Project/_apis/work/teamsettings/teamfieldvalues",
        ] {
            assert!(ok("GET", &format!("{base}/{res}")), "{res}");
            for m in ["POST", "PATCH", "DELETE"] {
                assert!(!ok(m, &format!("{base}/{res}")), "{m} {res}");
            }
        }
        assert!(ok("GET", &format!("{base}/My%20Project/_apis/wit/fields")));
        assert!(ok("OPTIONS", &format!("{base}/_apis/")));
        assert!(ok(
            "POST",
            &format!("{base}/My%20Project/_apis/wit/wiql?api-version=7.1")
        ));
        assert!(ok(
            "POST",
            &format!("{base}/My%20Project/_apis/wit/workitemsbatch")
        ));
        // Outside the collection, other origins, credentials, dot segments.
        assert!(!ok(
            "GET",
            "https://tfs.example.com/tfs/Other/_apis/projects"
        ));
        assert!(!ok(
            "GET",
            "https://tfs.example.com/tfs/Default%20Collection2/_apis"
        ));
        assert!(!ok("GET", &format!("{base}/../Other/_apis")));
        assert!(!ok("GET", &format!("{base}/%2e%2e/Other/_apis")));
        assert!(!ok(
            "GET",
            "http://tfs.example.com/tfs/Default%20Collection/_apis"
        ));
        assert!(!ok(
            "GET",
            "https://tfs.example.com:8443/tfs/Default%20Collection/_apis"
        ));
        assert!(!ok(
            "GET",
            "https://other.example.com/tfs/Default%20Collection/_apis"
        ));
        assert!(!ok(
            "GET",
            "https://u:p@tfs.example.com/tfs/Default%20Collection/_apis"
        ));
        assert!(!ok("GET", &format!("{base}/_apis#x")));
        // Encoded separators and dots, raw backslash.
        for path in [
            "_apis/wit%2f..%2fx",
            "_apis/wit%2Fx",
            "_apis/wit%5cx",
            "_apis/wit%5Cx",
            "_apis/a%2eb",
            "_apis/%2E%2E%2E",
        ] {
            assert!(!ok("GET", &format!("{base}/{path}")), "{path}");
        }
        assert!(!ok(
            "POST",
            &format!("{base}/My%20Project/_apis/wit%2Fwiql")
        ));
        // POST only to the two endpoints.
        assert!(!ok(
            "POST",
            &format!("{base}/My%20Project/_apis/wit/workitems/1")
        ));
        assert!(!ok(
            "POST",
            &format!("{base}/My%20Project/_apis/wit/wiql/extra")
        ));
        assert!(!ok("POST", &format!("{base}/Other/_apis/wit/wiql")));
        assert!(!ok("POST", &format!("{base}/_apis/wit/wiql")));
        // No other method, anywhere.
        for m in [
            "PUT", "PATCH", "DELETE", "HEAD", "get", "post", "CONNECT", "TRACE", "",
        ] {
            assert!(
                !ok(m, &format!("{base}/My%20Project/_apis/wit/wiql")),
                "{m}"
            );
        }
        // Without a project there is no POST target.
        let no_project = Roots::from_target(&Target {
            project: String::new(),
            ..target()
        })
        .unwrap();
        assert!(check_allowed(
            "POST",
            &url(&format!("{base}/My%20Project/_apis/wit/wiql")),
            &no_project
        )
        .is_err());
    }

    #[test]
    fn allowlist_extension_data_is_get_only() {
        use crate::azure_devops::extension_data::{
            data_api_version, document_resource, ExtensionId, LEGACY_COLLECTION,
            PROFILES_COLLECTION, PROJECTS_COLLECTION, SETTINGS_COLLECTION, SETTINGS_DOC_ID,
        };
        let r = roots();
        let ok = |m: &str, u: &Url| match check_allowed(m, u, &r) {
            Ok(()) => true,
            Err(e) => {
                assert_eq!(e.code, ErrorCode::Blocked, "{u}");
                false
            }
        };
        let root = r.scope(&Scope::Collection).unwrap();
        let version = data_api_version("7.1");
        let project = "00000000-0000-4000-8000-000000000001";
        // The reads `extension_data::read_shared` makes, as built for the transport.
        for resource in [
            document_resource(
                &ExtensionId::default(),
                SETTINGS_COLLECTION,
                Some(SETTINGS_DOC_ID),
            ),
            document_resource(&ExtensionId::default(), PROJECTS_COLLECTION, Some(project)),
            document_resource(&ExtensionId::default(), PROFILES_COLLECTION, None),
            document_resource(
                &ExtensionId::default(),
                LEGACY_COLLECTION,
                Some(&format!("profile-{project}")),
            ),
        ] {
            let u = with_api_version(&api_url(&root, &resource, &[]).unwrap(), &version);
            assert!(ok("GET", &u), "{u}");
            // A write to the same document or collection is refused.
            for m in ["POST", "PUT", "PATCH", "DELETE"] {
                assert!(!ok(m, &u), "{m} {u}");
            }
            // Only under this server and collection.
            for other in [
                "https://other.example.com/tfs/Default%20Collection/",
                "https://tfs.example.com/tfs/Other/",
                "http://tfs.example.com/tfs/Default%20Collection/",
            ] {
                let u = api_url(&url(other), &resource, &[]).unwrap();
                assert!(!ok("GET", &u), "{u}");
            }
        }
        // An id that would step out of the collection's documents is refused.
        let escape = url(&format!(
            "{root}_apis/{}/..%2F..%2Fadomap-settings",
            document_resource(&ExtensionId::default(), PROJECTS_COLLECTION, None)
        ));
        assert!(!ok("GET", &escape), "{escape}");
    }

    #[test]
    fn allowed_request_is_built_only_through_the_allowlist() {
        let r = roots();
        let base = "https://tfs.example.com/tfs/Default%20Collection";
        let build = |m: &str, u: &str| AllowedRequest::new(m, url(u), &r);
        let wiql = format!("{base}/My%20Project/_apis/wit/wiql?api-version=7.1");
        let ok = build("POST", &wiql).unwrap();
        assert_eq!(ok.method(), "POST");
        assert_eq!(ok.url().as_str(), wiql);
        let get = format!("{base}/_apis/projects?api-version=7.1");
        assert_eq!(build("GET", &get).unwrap().method(), "GET");
        let refused = [
            // Refused method.
            build("DELETE", &wiql),
            build("PATCH", &get),
            build("get", &get),
            // Refused POST path.
            build(
                "POST",
                &format!("{base}/My%20Project/_apis/wit/workitems/1"),
            ),
            build("POST", &get),
            // Outside the roots.
            build("GET", "https://tfs.example.com/tfs/Other/_apis/projects"),
            build(
                "GET",
                "https://other.example.com/tfs/Default%20Collection/_apis",
            ),
            build(
                "GET",
                "http://tfs.example.com/tfs/Default%20Collection/_apis",
            ),
        ];
        for r in refused {
            assert_eq!(r.unwrap_err().code, ErrorCode::Blocked);
        }
    }

    #[test]
    fn probe_walks_down_the_known_versions() {
        assert_eq!(next_version("7.1"), Some("7.0"));
        assert_eq!(next_version("7.0"), Some("6.0"));
        assert_eq!(next_version("6.0"), Some("5.0"));
        assert_eq!(next_version("5.0"), None);
        assert_eq!(next_version("7.2"), Some("7.1"));
        assert_eq!(next_version("6.1-preview.1"), Some("6.0"));
        assert_eq!(next_version("bogus"), None);
        let body = br#"{"message":"The requested REST API version of 7.1 is out of range for this server.","typeKey":"VssVersionOutOfRangeException"}"#;
        assert!(is_version_error(400, body));
        assert!(!is_version_error(404, body));
        assert!(!is_version_error(
            400,
            br#"{"message":"TF51005: bad query"}"#
        ));
        let proves = proves_version;
        for s in [200, 204, 400, 403, 404, 409] {
            assert!(proves(s), "{s}");
        }
        for s in [203, 302, 401, 407, 408, 429, 500, 503] {
            assert!(!proves(s), "{s}");
        }
    }

    #[test]
    fn status_mapping() {
        let code = |s: u16| map_status(s, Vec::new()).err().map(|e| e.code);
        assert_eq!(code(200), None);
        assert_eq!(code(203), Some(ErrorCode::Auth));
        assert_eq!(code(401), Some(ErrorCode::Auth));
        assert_eq!(code(403), Some(ErrorCode::Forbidden));
        assert_eq!(code(404), Some(ErrorCode::NotFound));
        assert_eq!(code(302), Some(ErrorCode::Unexpected));
        assert_eq!(code(500), Some(ErrorCode::Server));
        assert_eq!(code(400), Some(ErrorCode::Unexpected));
        // A 5xx keeps the body's message, redacted, so a cause such as TF400497 is visible.
        let e = map_status(
            500,
            br#"{"message":"TF400497: invalid. Authorization: Basic OmFiYw=="}"#.to_vec(),
        )
        .unwrap_err();
        assert_eq!(e.code, ErrorCode::Server);
        assert!(e.message.contains("(HTTP 500): TF400497"), "{}", e.message);
        assert!(!e.message.contains("OmFiYw"), "{}", e.message);
    }

    #[test]
    fn redaction() {
        // Shared with the extension's `redact` (src/ext/safety.ts).
        let file: serde_json::Value =
            serde_json::from_str(include_str!("../../testdata/redaction.json")).unwrap();
        let cases = file["cases"].as_array().unwrap();
        assert!(!cases.is_empty());
        for case in cases {
            let input = case["input"].as_str().unwrap();
            let expected = case["expected"].as_str().unwrap();
            assert_eq!(redact(input), expected, "{input}");
        }
        let message = map_status(
            400,
            br#"{"message":"bad header Authorization: Basic OmFiYw=="}"#.to_vec(),
        )
        .unwrap_err()
        .message;
        assert!(!message.contains("OmFiYw"), "{message}");
        // Echoes of a sent credential, percent-encoded too, are removed.
        let sent = [Secret::new("Basic OjErYS9i")]; // `:1+a/b`
        let err = AppError::new(
            ErrorCode::Auth,
            "a Basic%20OjErYS9i b OjErYS9i c %3A1%2Ba%2Fb d %3a1%2ba%2fb e 1+a/b f 1%2Ba%2Fb",
        );
        assert_eq!(
            scrub_sent(err, &sent).message,
            "a <redacted> b <redacted> c <redacted> d <redacted> e <redacted> f <redacted>"
        );
    }

    /// Method and body of one send.
    type SentRequest = (&'static str, Option<Vec<u8>>);

    /// A host answering from a queue (then `200 {}`), recording every send and every wait.
    /// Its sleep returns at once.
    struct ThrottleHost {
        roots: Roots,
        version: ApiVersion,
        replies: Mutex<std::collections::VecDeque<Reply>>,
        sends: Mutex<Vec<SentRequest>>,
        sleeps: Mutex<Vec<Duration>>,
        waits: Mutex<Vec<(u16, Duration, Option<usize>)>>,
        /// Its own, so the tests do not share the collection's.
        gate: Arc<throttle::Gate>,
        /// Unix milliseconds; each sleep moves it on.
        clock: std::sync::atomic::AtomicU64,
        in_flight: std::sync::atomic::AtomicUsize,
        most_in_flight: std::sync::atomic::AtomicUsize,
    }

    /// Ready on the second poll: lets the other futures of a `join_all` run.
    async fn yield_once() {
        let mut yielded = false;
        std::future::poll_fn(|_| {
            if yielded {
                std::task::Poll::Ready(())
            } else {
                yielded = true;
                std::task::Poll::Pending
            }
        })
        .await
    }

    /// 2026-12-19 12:00:00 UTC.
    const NOW_MS: u64 = 1_797_681_600_000;

    fn reply(status: u16, headers: &[(&str, &str)]) -> Reply {
        let rate = throttle::RateHeaders::from_lookup(|name| {
            headers
                .iter()
                .find(|(n, _)| n.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.to_string())
        });
        Reply::new(status, br#"{"message":"synthetic"}"#.to_vec()).with_rate(rate)
    }

    fn host(replies: Vec<Reply>) -> ThrottleHost {
        ThrottleHost {
            roots: roots(),
            version: ApiVersion::new(&target().connection),
            replies: Mutex::new(replies.into()),
            sends: Mutex::default(),
            sleeps: Mutex::default(),
            waits: Mutex::default(),
            gate: Arc::new(throttle::Gate::new()),
            clock: NOW_MS.into(),
            in_flight: Default::default(),
            most_in_flight: Default::default(),
        }
    }

    impl ThrottleHost {
        fn sends(&self) -> usize {
            self.sends.lock().unwrap().len()
        }
        fn sleeps(&self) -> Vec<Duration> {
            self.sleeps.lock().unwrap().clone()
        }
    }

    impl SendAuthenticated for ThrottleHost {
        fn roots(&self) -> &Roots {
            &self.roots
        }
        fn api_version(&self) -> &ApiVersion {
            &self.version
        }
        async fn send_authenticated(
            &self,
            request: &AllowedRequest,
            body: Option<&[u8]>,
            _sent: &mut Vec<Secret>,
        ) -> Result<Reply, AppError> {
            use std::sync::atomic::Ordering::SeqCst;
            self.sends
                .lock()
                .unwrap()
                .push((request.method(), body.map(|b| b.to_vec())));
            let next = self.replies.lock().unwrap().pop_front();
            let now = self.in_flight.fetch_add(1, SeqCst) + 1;
            self.most_in_flight.fetch_max(now, SeqCst);
            yield_once().await;
            self.in_flight.fetch_sub(1, SeqCst);
            Ok(next.unwrap_or_else(|| Reply::new(200, b"{}".to_vec())))
        }
        async fn sleep(&self, duration: Duration) {
            self.sleeps.lock().unwrap().push(duration);
            let ms = u64::try_from(duration.as_millis()).unwrap();
            self.clock
                .fetch_add(ms, std::sync::atomic::Ordering::SeqCst);
            yield_once().await;
        }
        fn now_unix_ms(&self) -> u64 {
            self.clock.load(std::sync::atomic::Ordering::SeqCst)
        }
        fn throttle_gate(&self) -> Arc<throttle::Gate> {
            self.gate.clone()
        }
        fn waiting(
            &self,
            _request: &AllowedRequest,
            status: u16,
            wait: Duration,
            retry: Option<usize>,
            _sent: &[Secret],
        ) {
            self.waits.lock().unwrap().push((status, wait, retry));
        }
    }

    /// Runs a future that never waits (the fake host answers at once).
    fn block_on<F: Future>(future: F) -> F::Output {
        let mut future = std::pin::pin!(future);
        let mut cx = std::task::Context::from_waker(std::task::Waker::noop());
        loop {
            if let std::task::Poll::Ready(out) = future.as_mut().poll(&mut cx) {
                return out;
            }
        }
    }

    fn get_projects(h: &ThrottleHost) -> Result<Vec<u8>, AppError> {
        block_on(get(h, &Scope::Collection, "projects", &[]))
    }

    #[test]
    fn redirect_with_a_challenge_is_an_auth_error() {
        // Azure DevOps Services: a wrong or missing token gets a 302 to sign-in that carries
        // `WWW-Authenticate`. One send, not followed, the auth error, no version decided.
        let h = host(vec![reply(302, &[]).with_challenge(true)]);
        let err = get_projects(&h).unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);
        assert!(err
            .message
            .starts_with("The token is missing, invalid or expired"));
        assert_eq!(h.sends(), 1);
        assert!(h.version.decided().is_none());
        // A redirect without a challenge still points at the address.
        let h = host(vec![reply(301, &[])]);
        let err = get_projects(&h).unwrap_err();
        assert_eq!(err.code, ErrorCode::Unexpected);
        assert!(err.message.contains("Check the server address"));
        // A challenge on any other status changes nothing.
        let code = |r: Reply| map_reply(r).err().map(|e| e.code);
        assert_eq!(code(reply(200, &[]).with_challenge(true)), None);
        assert_eq!(
            code(reply(403, &[]).with_challenge(true)),
            Some(ErrorCode::Forbidden)
        );
        assert_eq!(
            code(reply(307, &[]).with_challenge(true)),
            Some(ErrorCode::Auth)
        );
    }

    #[test]
    fn throttled_requests_wait_as_asked_then_succeed() {
        // `Retry-After` in seconds, then a 200: one wait, two sends.
        let h = host(vec![reply(429, &[("Retry-After", "2")])]);
        assert_eq!(get_projects(&h).unwrap(), b"{}");
        assert_eq!(h.sends(), 2);
        assert_eq!(h.sleeps(), [Duration::from_secs(2)]);
        assert_eq!(
            *h.waits.lock().unwrap(),
            [(429, Duration::from_secs(2), Some(2))]
        );
        // A 429 does not decide the api-version; the 200 after it does.
        assert!(h.version.decided().is_some());

        // As an HTTP date, against the host's clock; a 503 with `Retry-After` too.
        let h = host(vec![
            reply(429, &[("retry-after", "Sat, 19 Dec 2026 12:00:05 GMT")]),
            reply(503, &[("Retry-After", "1")]),
        ]);
        assert!(get_projects(&h).is_ok());
        assert_eq!(h.sends(), 3);
        assert_eq!(h.sleeps(), [Duration::from_secs(5), Duration::from_secs(1)]);

        // No `Retry-After`: a backoff with jitter.
        let h = host(vec![reply(429, &[])]);
        assert!(get_projects(&h).is_ok());
        let wait = h.sleeps()[0];
        assert!(
            wait >= Duration::from_secs(2) && wait < Duration::from_secs(3),
            "{wait:?}"
        );

        // The read-only POST queries are sent again, with the same body.
        let h = host(vec![reply(429, &[("Retry-After", "1")])]);
        let query = serde_json::json!({"query": "q"});
        assert!(block_on(post(&h, PostEndpoint::Wiql, &query)).is_ok());
        let sends = h.sends.lock().unwrap().clone();
        let body = br#"{"query":"q"}"#.to_vec();
        assert_eq!(sends, [("POST", Some(body.clone())), ("POST", Some(body))]);
    }

    #[test]
    fn throttling_gives_up_with_a_clear_error() {
        // At most `MAX_ATTEMPTS` sends, then the server's last figure.
        let h = host(vec![
            reply(429, &[("Retry-After", "3")]),
            reply(429, &[("Retry-After", "3")]),
            reply(429, &[("Retry-After", "4")]),
        ]);
        let err = get_projects(&h).unwrap_err();
        assert_eq!(err.code, ErrorCode::Server);
        assert_eq!(
            err.message,
            "The server is throttling requests; try again in 4 s."
        );
        assert_eq!(h.sends(), throttle::MAX_ATTEMPTS);
        assert_eq!(h.sleeps().len(), throttle::MAX_ATTEMPTS - 1);

        // A wait over the maximum is not made.
        let h = host(vec![reply(429, &[("Retry-After", "120")])]);
        let err = get_projects(&h).unwrap_err();
        assert!(
            err.message.ends_with("try again in 120 s."),
            "{}",
            err.message
        );
        assert_eq!((h.sends(), h.sleeps().len()), (1, 0));

        // A 503 without `Retry-After` and other 4xx (with one) are not retried.
        for (status, code) in [
            (503, ErrorCode::Server),
            (400, ErrorCode::Unexpected),
            (403, ErrorCode::Forbidden),
            (404, ErrorCode::NotFound),
        ] {
            let headers: &[(&str, &str)] = if status == 503 {
                &[]
            } else {
                &[("Retry-After", "1")]
            };
            let h = host(vec![reply(status, headers)]);
            assert_eq!(get_projects(&h).unwrap_err().code, code, "{status}");
            assert_eq!((h.sends(), h.sleeps().len()), (1, 0), "{status}");
        }
    }

    #[test]
    fn delayed_successes_are_paced() {
        // The next request waits.
        let h = host(vec![reply(200, &[("X-RateLimit-Delay", "0.500")])]);
        assert!(get_projects(&h).is_ok());
        assert!(h.sleeps().is_empty());
        assert!(get_projects(&h).is_ok());
        assert_eq!(h.sleeps(), [Duration::from_millis(500)]);
        assert_eq!(
            *h.waits.lock().unwrap(),
            [(200, Duration::from_millis(500), None)]
        );
        let low = [("X-RateLimit-Remaining", "3"), ("X-RateLimit-Limit", "200")];
        let h = host(vec![reply(200, &low)]);
        assert!(get_projects(&h).is_ok());
        assert_eq!(h.sleeps(), [Duration::from_secs(1)]);
        let plenty = [
            ("X-RateLimit-Remaining", "180"),
            ("X-RateLimit-Limit", "200"),
        ];
        let h = host(vec![reply(200, &plenty)]);
        assert!(get_projects(&h).is_ok());
        assert!(h.sleeps().is_empty());
    }

    #[test]
    fn throttled_successes_send_one_at_a_time_until_the_signals_stop() {
        use std::sync::atomic::Ordering::SeqCst;
        let delayed = || {
            reply(
                200,
                &[("X-RateLimit-Remaining", "0"), ("X-RateLimit-Delay", "2")],
            )
        };
        let h = host(vec![
            reply(
                200,
                &[("X-RateLimit-Remaining", "0"), ("Retry-After", "90")],
            ),
            delayed(),
            delayed(),
            delayed(),
            delayed(),
            reply(200, &[]),
        ]);
        let many = |n: usize| {
            block_on(futures::future::join_all(
                (0..n).map(|_| get(&h, &Scope::Collection, "projects", &[])),
            ))
        };
        let waits = || -> Vec<Duration> {
            h.sleeps()
                .into_iter()
                .filter(|d| *d != throttle::SLOT_POLL)
                .collect()
        };
        // `Retry-After` on a 200: serial mode, and the next request waits, at most
        // `MAX_GATE_WAIT`.
        assert!(get_projects(&h).is_ok());
        assert!(h.gate.is_serial() && h.sleeps().is_empty());
        // Four at once go one at a time, each after the wait the one before asked for.
        assert!(many(4).iter().all(Result::is_ok));
        assert_eq!(h.most_in_flight.load(SeqCst), 1);
        let two = Duration::from_secs(2);
        assert_eq!(waits(), [throttle::MAX_GATE_WAIT, two, two, two]);
        // The next one waits too; its 200 has no signal and ends serial mode.
        assert!(get_projects(&h).is_ok());
        assert_eq!(waits().last(), Some(&two));
        assert!(!h.gate.is_serial());
        // Concurrency is back.
        assert!(many(3).iter().all(Result::is_ok));
        assert_eq!(h.most_in_flight.load(SeqCst), 3);

        // A 429 starts serial mode too; a signalled 200 after its retry keeps it.
        let h = host(vec![reply(429, &[("Retry-After", "1")]), delayed()]);
        assert!(get_projects(&h).is_ok());
        assert!(h.gate.is_serial());
    }
}
