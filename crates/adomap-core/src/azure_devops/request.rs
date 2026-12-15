//! Request rules every `Transport` applies (security-sensitive). Kept here, once, so the
//! desktop transport (`src-tauri`, reqwest) and the browser transport (`adomap-wasm`, `fetch`)
//! cannot drift apart.
//!
//! - URLs: `Roots` from the `Target` (connection and project), `api_url`, `with_api_version`.
//! - Read-only allowlist: `check_allowed` only, and tested here. A transport sends only what
//!   an `AllowedRequest` holds, and `AllowedRequest::new` is the only way to build one: it runs
//!   `check_allowed` on the final URL (with `api-version`). Build one per URL, and send every
//!   auth round of that URL from it.
//! - Redirects: never followed, so a `3xx` cannot lead a request outside the allowlist. The
//!   native transport uses `reqwest::redirect::Policy::none()`; a browser `fetch` transport
//!   must set `redirect: "manual"` or `"error"`. `map_status` turns a `3xx` into an error.
//! - `api-version`: `connection.api_version` (the default when empty), probing downward (7.1,
//!   7.0, 6.0, 5.0) when the server rejects it, decided once per transport (`ApiVersion`,
//!   `execute`). Each host gives only its authenticated send loop (`SendAuthenticated`), which
//!   receives an `AllowedRequest` built by `execute`; `get`, `post`, the allowlist check and
//!   the probe are here.
//! - Status mapping (`map_status`) and redaction (`redact`, `scrub_sent`, `network_error`):
//!   never let a token, an `Authorization` value or a URL with credentials reach an error message.
use std::future::Future;
use std::sync::Mutex;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use url::Url;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::{validate_segment, validate_server_url, Connection, Target};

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
/// - `GET` and `OPTIONS`: anything under `{server}/{collection}/`.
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
    /// Returns the status and body of the first non-401 response. Every credential sent (and
    /// every token received) is added to `sent`, so `execute` can remove it from the error.
    fn send_authenticated(
        &self,
        request: &AllowedRequest,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
    ) -> impl Future<Output = Result<(u16, Vec<u8>), AppError>> + MaybeSend;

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
        let (status, bytes) = host.send_authenticated(&allowed, body, sent).await?;
        if is_version_error(status, &bytes) {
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
        return map_status(status, bytes);
    }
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

/// `message (detail)`, with `detail` redacted and shortened; `message` alone when the detail
/// is empty.
pub fn with_detail(message: &str, detail: &str) -> String {
    let detail = short_detail(detail);
    if detail.is_empty() {
        message.to_string()
    } else {
        format!("{message} ({detail})")
    }
}

/// `text` redacted and cut to 200 characters, for an error message.
pub fn short_detail(text: &str) -> String {
    redact(text).chars().take(200).collect()
}

/// Removes credentials from text that may end up in an error message: the value after an
/// `Authorization` header name, the whole credential after an auth scheme (`Basic`,
/// `Bearer`, `Negotiate`, `NTLM`, any case), `token=`/`pat=`/`password=` values, and the
/// user information of URLs.
pub fn redact(text: &str) -> String {
    redact_schemes(&redact_userinfo(text))
}

fn redact_userinfo(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("://") {
        let (head, tail) = rest.split_at(i + 3);
        out.push_str(head);
        let end = tail
            .find(|c: char| c == '/' || c == '?' || c == '#' || c.is_whitespace())
            .unwrap_or(tail.len());
        let authority = &tail[..end];
        match authority.rfind('@') {
            Some(at) => {
                out.push_str("<redacted>");
                out.push_str(&authority[at..]);
            }
            None => out.push_str(authority),
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

fn redact_schemes(text: &str) -> String {
    const SCHEMES: [&str; 4] = ["basic", "bearer", "negotiate", "ntlm"];
    const KEYS: [&str; 3] = ["token=", "pat=", "password="];
    let lower = text.to_ascii_lowercase();
    // End of the run of characters starting at `from` that `stop` does not match.
    let run_end = |from: usize, stop: &dyn Fn(char) -> bool| {
        text[from..].find(stop).map_or(text.len(), |e| from + e)
    };
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let boundary = i == 0 || !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric());
        let rest = &lower[i..];
        if boundary && rest.starts_with("authorization") {
            // Header name, in any form (`Authorization:`, `authorization_header=`, a JSON
            // key, prose): drop everything up to the end of the line.
            out.push_str("Authorization: <redacted>");
            i = run_end(i, &|c| matches!(c, '\n' | '\r'));
            continue;
        }
        // Percent-encoded (`Basic%20…`, `…%20Basic%20…`): the scheme and the credential
        // end at a blank, a quote or the next query parameter.
        let encoded = |s: &str| rest[s.len()..].starts_with("%20");
        if boundary || lower[..i].ends_with("%20") {
            if let Some(scheme) = SCHEMES.iter().find(|s| {
                rest.starts_with(*s) && (rest[s.len()..].starts_with([' ', '\t']) || encoded(s))
            }) {
                // Everything up to the next blank or quote is the credential, whatever it
                // looks like.
                let after = i + scheme.len();
                let start = if encoded(scheme) {
                    after + 3
                } else {
                    after
                        + (text[after..].len()
                            - text[after..].trim_start_matches([' ', '\t']).len())
                };
                out.push_str(&text[i..start]);
                out.push_str("<redacted>");
                i = if encoded(scheme) {
                    run_end(start, &|c| {
                        c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '&' | '#')
                    })
                } else {
                    run_end(start, &|c| {
                        c.is_whitespace() || matches!(c, '"' | '\'' | '`')
                    })
                };
                continue;
            }
        }
        if boundary {
            if let Some(key) = KEYS.iter().find(|k| rest.starts_with(*k)) {
                let start = i + key.len();
                out.push_str(&text[i..start]);
                out.push_str("<redacted>");
                i = run_end(start, &|c| {
                    c.is_whitespace() || matches!(c, '&' | '#' | '"' | '\'' | '`')
                });
                continue;
            }
        }
        let c = text[i..].chars().next().unwrap_or(' ');
        out.push(c);
        i += c.len_utf8();
    }
    out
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
        500..=599 => Err(AppError::new(
            ErrorCode::Server,
            format!("The server failed to answer (HTTP {code})."),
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
    }

    #[test]
    fn redaction() {
        let cases = [
            (
                "Authorization: Basic OmFiYw==\nnext",
                "Authorization: <redacted>\nnext",
            ),
            (
                "header authorization=Negotiate YIIabc",
                "header Authorization: <redacted>",
            ),
            // Any text after the word: the rest of the line goes.
            (
                "  \"System.Description\": \"Authorization flow for the app\",\n  \"x\": 1",
                "  \"System.Description\": \"Authorization: <redacted>\n  \"x\": 1",
            ),
            (
                "Invalid Authorization header value s3cret",
                "Invalid Authorization: <redacted>",
            ),
            ("Authorization header: s3cret", "Authorization: <redacted>"),
            (
                "Authorization -> s3cret\nnext",
                "Authorization: <redacted>\nnext",
            ),
            ("authorization_header=s3cret", "Authorization: <redacted>"),
            (
                "{\\\"Authorization\\\":\\\"s3cret\\\"}",
                "{\\\"Authorization: <redacted>",
            ),
            (
                "h=Authorization%3A%20Basic%20czNjcmV0",
                "h=Authorization: <redacted>",
            ),
            (
                "a?h=Basic%20czNjcmV0&x=1 b%20Bearer%20czNjcmV0 c",
                "a?h=Basic%20<redacted>&x=1 b%20Bearer%20<redacted> c",
            ),
            (
                "{\"authorization\": \"OmFiYw==\"}",
                "{\"Authorization: <redacted>",
            ),
            ("sent Basic OmFiYw== to it", "sent Basic <redacted> to it"),
            ("Bearer eyJhbGciOiJIUzI1NiJ9.x.y", "Bearer <redacted>"),
            ("NTLM TlRMTVNTUAABAAAAB4IIog==", "NTLM <redacted>"),
            (
                "https://user:secret@tfs.example.com/tfs?a",
                "https://<redacted>@tfs.example.com/tfs?a",
            ),
            ("basic abc", "basic <redacted>"),
            ("BASIC abc def", "BASIC <redacted> def"),
            ("Negotiate  yiiabc", "Negotiate  <redacted>"),
            ("ntlm TlRM+/=!x,y\tz", "ntlm <redacted>\tz"),
            ("bearer a.b.c\"}", "bearer <redacted>\"}"),
            ("Basic", "Basic"),
            ("the Basic process", "the Basic <redacted>"),
            ("?token=abc%3D&x=1", "?token=<redacted>&x=1"),
            ("access_token=abc def", "access_token=<redacted> def"),
            ("PAT=xyz#f", "PAT=<redacted>#f"),
            ("a&Password=p@ss:w0rd!", "a&Password=<redacted>"),
            ("xpat=1 compat=2", "xpat=1 compat=2"),
            (
                "no secrets here: https://tfs.example.com/x",
                "no secrets here: https://tfs.example.com/x",
            ),
        ];
        for (input, expected) in cases {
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
}
