//! Real `Transport` (security-sensitive).
//!
//! - reqwest with rustls and the OS trust store (rustls-platform-verifier), plus the PEM
//!   bundle at `settings.ca_cert_path` if set. No option to ignore certificate errors.
//! - Auth: `Authenticator::begin(host)`, pre-emptive header, then answer 401 challenges
//!   (bounded rounds).
//! - `api-version`: `settings.api_version`, probing downward (7.1, 7.0, 6.0, 5.0) when the
//!   server rejects it. Decided once per transport.
//! - Read-only allowlist, kept in `check_allowed` only and tested. Redirects are not followed.
//! - Never log a token, an `Authorization` header or a URL with credentials.
use std::sync::Mutex;
use std::time::Duration;

use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, WWW_AUTHENTICATE};
use reqwest::{Method, StatusCode, Url};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::{validate_segment, validate_server_url, Settings};
use crate::services::ports::Authenticator;

use super::transport::{PostEndpoint, Scope, Transport};

/// Known `api-version` values, highest first. The probe walks down this list.
const API_VERSIONS: [&str; 4] = ["7.1", "7.0", "6.0", "5.0"];
/// Challenge/response rounds after the first request (NTLM needs two).
const MAX_AUTH_ROUNDS: usize = 3;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);

/// The addresses requests may go to, derived from the settings.
#[derive(Debug, Clone)]
pub(crate) struct Roots {
    /// `{server}/{collection}/`
    collection: Url,
    /// `{server}/{collection}/{project}/`, `None` when no project is set.
    project: Option<Url>,
}

impl Roots {
    pub(crate) fn from_settings(settings: &Settings) -> Result<Self, AppError> {
        let server = validate_server_url(&settings.server_url, settings.allow_http)
            .map_err(|e| AppError::new(ErrorCode::InvalidInput, e.0))?;
        let collection = validate_segment(&settings.collection, "collection")
            .map_err(|e| AppError::new(ErrorCode::InvalidInput, e.0))?;
        let server = Url::parse(&server)
            .map_err(|_| AppError::new(ErrorCode::InvalidInput, "Invalid server address."))?;
        let collection = child_dir(&server, &collection)?;
        let project = if settings.project.trim().is_empty() {
            None
        } else {
            let project = validate_segment(&settings.project, "project")
                .map_err(|e| AppError::new(ErrorCode::InvalidInput, e.0))?;
            Some(child_dir(&collection, &project)?)
        };
        Ok(Roots {
            collection,
            project,
        })
    }

    fn project(&self) -> Result<&Url, AppError> {
        self.project
            .as_ref()
            .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "No project is set."))
    }

    fn scope(&self, scope: &Scope) -> Result<Url, AppError> {
        match scope {
            Scope::Collection => Ok(self.collection.clone()),
            Scope::Project => Ok(self.project()?.clone()),
            Scope::Team(team) => {
                let team = validate_segment(team, "team")
                    .map_err(|e| AppError::new(ErrorCode::InvalidInput, e.0))?;
                child_dir(self.project()?, &team)
            }
        }
    }

    /// Path of a `POST` target. Used both to build the URL and by the allowlist.
    fn post_path(&self, endpoint: PostEndpoint) -> Result<String, AppError> {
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

/// `{root}_apis/{resource}?{query}`. `resource` is already percent-encoded by the caller.
pub(crate) fn api_url(root: &Url, resource: &str, query: &[(&str, &str)]) -> Result<Url, AppError> {
    if resource.is_empty()
        || resource.starts_with('/')
        || resource.contains(['?', '#', '\\'])
        || resource.chars().any(char::is_whitespace)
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
fn with_api_version(url: &Url, version: &str) -> Url {
    let mut url = url.clone();
    url.query_pairs_mut().append_pair("api-version", version);
    url
}

/// The read-only allowlist. Every request goes through it.
///
/// - Same scheme, host and port as the server; no credentials or fragment in the URL.
/// - `GET` and `OPTIONS`: anything under `{server}/{collection}/`.
/// - `POST`: only the WIQL and `workitemsbatch` endpoints of the project.
/// - Anything else is refused.
pub(crate) fn check_allowed(method: &Method, url: &Url, roots: &Roots) -> Result<(), AppError> {
    let refused = || {
        AppError::new(
            ErrorCode::Unexpected,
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
    let allowed = if *method == Method::GET || *method == Method::OPTIONS {
        // `Url` resolves `.`/`..` (also `%2e`) when parsing, so a prefix check is sound.
        path.starts_with(base.path())
    } else if *method == Method::POST {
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

fn parse_version(v: &str) -> Option<(u32, u32)> {
    let numeric = v.trim().split('-').next()?;
    let (major, minor) = numeric.split_once('.').unwrap_or((numeric, "0"));
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// The next lower known `api-version` after `current`, or `None` at the bottom.
pub(crate) fn next_version(current: &str) -> Option<&'static str> {
    let current = parse_version(current)?;
    API_VERSIONS
        .into_iter()
        .find(|v| parse_version(v).is_some_and(|v| v < current))
}

/// Whether the server rejected the `api-version` (400 with a version exception).
pub(crate) fn is_version_error(status: StatusCode, body: &[u8]) -> bool {
    if status != StatusCode::BAD_REQUEST {
        return false;
    }
    let text = String::from_utf8_lossy(body);
    text.contains("VssVersionOutOfRangeException")
        || text.contains("VssInvalidPreviewVersionException")
        || (text.contains("API version") && text.contains("out of range"))
}

/// Removes credentials from text that may end up in an error message: the value after an
/// `Authorization` header name, credential-looking tokens after an auth scheme, and the
/// user information of URLs.
pub(crate) fn redact(text: &str) -> String {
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
    let is_token_char =
        |c: char| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=' | '-' | '_' | '.' | '~');
    let lower = text.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < text.len() {
        let boundary = i == 0 || !text[..i].ends_with(|c: char| c.is_ascii_alphanumeric());
        let rest = &lower[i..];
        if boundary && rest.starts_with("authorization") {
            // Header name: drop everything up to the end of the line.
            let end = text[i..].find(['\n', '\r']).map_or(text.len(), |e| i + e);
            out.push_str("Authorization: <redacted>");
            i = end;
            continue;
        }
        if boundary {
            if let Some(scheme) = SCHEMES
                .iter()
                .find(|s| rest.starts_with(*s) && rest[s.len()..].starts_with([' ', '\t']))
            {
                let after = i + scheme.len();
                let start = after + (text[after..].len() - text[after..].trim_start().len());
                let len = text[start..]
                    .find(|c: char| !is_token_char(c))
                    .unwrap_or(text.len() - start);
                let token = &text[start..start + len];
                // Plain words ("Basic process") stay; anything credential-like goes.
                let plain_word = token.len() < 20 && token.chars().all(|c| c.is_ascii_lowercase());
                out.push_str(&text[i..start]);
                out.push_str(if plain_word { token } else { "<redacted>" });
                i = start + len;
                continue;
            }
        }
        let c = text[i..].chars().next().unwrap_or(' ');
        out.push(c);
        i += c.len_utf8();
    }
    out
}

/// Short, redacted detail from the innermost error causes.
fn error_detail(err: &(dyn std::error::Error + 'static)) -> String {
    let mut parts = Vec::new();
    let mut current = err.source();
    while let Some(e) = current {
        parts.push(e.to_string());
        current = e.source();
    }
    let detail = redact(parts.last().map(String::as_str).unwrap_or(""));
    detail.chars().take(200).collect()
}

fn map_reqwest_error(err: reqwest::Error) -> AppError {
    let err = err.without_url();
    let mut chain = String::new();
    let mut current: Option<&(dyn std::error::Error + 'static)> = Some(&err);
    while let Some(e) = current {
        chain.push_str(&e.to_string().to_ascii_lowercase());
        chain.push(' ');
        current = e.source();
    }
    let detail = error_detail(&err);
    let with_detail = |msg: &str| {
        if detail.is_empty() {
            msg.to_string()
        } else {
            format!("{msg} ({detail})")
        }
    };
    if chain.contains("certificate") || chain.contains("tls") || chain.contains("handshake") {
        AppError::new(
            ErrorCode::Tls,
            with_detail("The secure connection to the server failed. Check the server address and the CA certificate setting."),
        )
    } else if err.is_timeout() {
        AppError::new(ErrorCode::Network, "The server did not answer in time.")
    } else if err.is_builder() {
        AppError::new(ErrorCode::Unexpected, with_detail("Invalid request."))
    } else if err.is_connect() {
        AppError::new(
            ErrorCode::Network,
            with_detail("Could not connect to the server."),
        )
    } else {
        AppError::new(
            ErrorCode::Network,
            with_detail("The connection to the server failed."),
        )
    }
}

/// Maps a final (non-401) response to the body or an error.
pub(crate) fn map_status(status: StatusCode, body: Vec<u8>) -> Result<Vec<u8>, AppError> {
    let code = status.as_u16();
    match status {
        // Azure DevOps answers an invalid PAT with 203 and a sign-in page in some setups.
        StatusCode::NON_AUTHORITATIVE_INFORMATION => Err(AppError::new(
            ErrorCode::Auth,
            "The server did not accept the credentials (sign-in page returned).",
        )),
        s if s.is_success() => Ok(body),
        StatusCode::UNAUTHORIZED => Err(AppError::new(
            ErrorCode::Auth,
            "The server did not accept the credentials.",
        )),
        StatusCode::FORBIDDEN => Err(AppError::new(
            ErrorCode::Forbidden,
            "Access denied: the account lacks permission for this project.",
        )),
        StatusCode::NOT_FOUND => Err(AppError::new(
            ErrorCode::NotFound,
            "Not found: check the server address, collection and project.",
        )),
        s if s.is_redirection() => Err(AppError::new(
            ErrorCode::Unexpected,
            format!("The server answered with a redirect (HTTP {code}), which is not followed. Check the server address."),
        )),
        s if s.is_server_error() => Err(AppError::new(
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

/// The `message` of an Azure DevOps error body, redacted and shortened.
fn server_message(body: &[u8]) -> Option<String> {
    let value: serde_json::Value = serde_json::from_slice(body).ok()?;
    let message = value.get("message")?.as_str()?;
    Some(redact(message).chars().take(300).collect())
}

fn header_value(secret: &Secret) -> Result<HeaderValue, AppError> {
    let mut value = HeaderValue::from_str(secret.expose()).map_err(|_| {
        AppError::new(
            ErrorCode::Auth,
            "The credentials contain characters that cannot be sent.",
        )
    })?;
    value.set_sensitive(true);
    Ok(value)
}

pub struct HttpTransport<'a> {
    client: reqwest::Client,
    roots: Roots,
    host: String,
    configured_version: String,
    /// `api-version` the server accepted, once known.
    decided_version: Mutex<Option<String>>,
    auth: &'a dyn Authenticator,
}

impl<'a> HttpTransport<'a> {
    pub fn new(settings: &Settings, auth: &'a dyn Authenticator) -> Result<Self, AppError> {
        let roots = Roots::from_settings(settings)?;
        let host = roots.collection.host_str().unwrap_or_default().to_string();
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .https_only(!settings.allow_http)
            .user_agent(concat!("adomap/", env!("CARGO_PKG_VERSION")));
        let ca_path = settings.ca_cert_path.trim();
        if !ca_path.is_empty() {
            let pem = std::fs::read(ca_path).map_err(|_| {
                AppError::new(ErrorCode::Tls, "Could not read the CA certificate file.")
            })?;
            let certs = reqwest::Certificate::from_pem_bundle(&pem)
                .ok()
                .filter(|c| !c.is_empty())
                .ok_or_else(|| {
                    AppError::new(
                        ErrorCode::Tls,
                        "The CA certificate file holds no PEM certificate.",
                    )
                })?;
            // Merged with the OS trust store (platform verifier with extra roots).
            builder = builder.tls_certs_merge(certs);
        }
        let client = builder.build().map_err(|e| {
            AppError::new(
                ErrorCode::Tls,
                format!(
                    "Could not set up secure connections: {}",
                    error_detail(&e.without_url())
                ),
            )
        })?;
        Ok(HttpTransport {
            client,
            roots,
            host,
            configured_version: settings.api_version.trim().to_string(),
            decided_version: Mutex::new(None),
            auth,
        })
    }

    fn decided(&self) -> Option<String> {
        self.decided_version
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .clone()
    }

    fn decide(&self, version: &str) {
        let mut guard = self
            .decided_version
            .lock()
            .unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            *guard = Some(version.to_string());
        }
    }

    /// Sends with the `api-version` probe. `url` has no `api-version` yet.
    async fn execute(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, AppError> {
        let decided = self.decided();
        let probing = decided.is_none();
        let mut version = decided.unwrap_or_else(|| self.configured_version.clone());
        loop {
            let full = with_api_version(&url, &version);
            let (status, bytes) = self
                .send_authenticated(method.clone(), full, body.clone())
                .await?;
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
            if probing && status.is_success() {
                self.decide(&version);
            }
            return map_status(status, bytes);
        }
    }

    /// One request with the auth handshake. Returns the first non-401 response.
    async fn send_authenticated(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
    ) -> Result<(StatusCode, Vec<u8>), AppError> {
        check_allowed(&method, &url, &self.roots)?;
        let mut exchange = self.auth.begin(&self.host)?;
        let mut credentials = exchange.next(None)?;
        for round in 0..=MAX_AUTH_ROUNDS {
            let mut request = self
                .client
                .request(method.clone(), url.clone())
                .header(ACCEPT, "application/json");
            if let Some(secret) = &credentials {
                request = request.header(AUTHORIZATION, header_value(secret)?);
            }
            if let Some(body) = &body {
                request = request
                    .header(CONTENT_TYPE, "application/json")
                    .body(body.clone());
            }
            let response = request.send().await.map_err(map_reqwest_error)?;
            let status = response.status();
            if status != StatusCode::UNAUTHORIZED {
                let bytes = response.bytes().await.map_err(map_reqwest_error)?;
                return Ok((status, bytes.to_vec()));
            }
            if round == MAX_AUTH_ROUNDS {
                break;
            }
            let challenges: Vec<String> = response
                .headers()
                .get_all(WWW_AUTHENTICATE)
                .iter()
                .filter_map(|v| v.to_str().ok().map(str::to_string))
                .collect();
            // Read the body so the connection can be reused (connection-bound schemes).
            let _ = response.bytes().await;
            let mut next = None;
            for challenge in &challenges {
                if let Some(secret) = exchange.next(Some(challenge))? {
                    next = Some(secret);
                    break;
                }
            }
            match next {
                Some(secret) => credentials = Some(secret),
                None => break,
            }
        }
        Err(AppError::new(
            ErrorCode::Auth,
            "The server did not accept the credentials.",
        ))
    }
}

impl Transport for HttpTransport<'_> {
    async fn get(
        &self,
        scope: &Scope,
        resource: &str,
        query: &[(&str, &str)],
    ) -> Result<Vec<u8>, AppError> {
        let root = self.roots.scope(scope)?;
        let url = api_url(&root, resource, query)?;
        self.execute(Method::GET, url, None).await
    }

    async fn post(
        &self,
        endpoint: PostEndpoint,
        body: &serde_json::Value,
    ) -> Result<Vec<u8>, AppError> {
        let mut url = self.roots.collection.clone();
        url.set_path(&self.roots.post_path(endpoint)?);
        let body = serde_json::to_vec(body)
            .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not encode the request."))?;
        self.execute(Method::POST, url, Some(body)).await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::infra::auth::pat::PatAuthenticator;

    fn settings() -> Settings {
        Settings {
            server_url: "https://tfs.example.com/tfs".into(),
            collection: "Default Collection".into(),
            project: "My Project".into(),
            ..Settings::default()
        }
    }

    fn roots() -> Roots {
        Roots::from_settings(&settings()).unwrap()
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
        let root_settings = Settings {
            server_url: "https://tfs.example.com/".into(),
            collection: "DefaultCollection".into(),
            ..settings()
        };
        let r = Roots::from_settings(&root_settings).unwrap();
        assert_eq!(
            r.collection.as_str(),
            "https://tfs.example.com/DefaultCollection/"
        );
        for bad in ["/wit", "wit?x=1", "wit#f", "", "a b"] {
            assert!(api_url(&r.collection, bad, &[]).is_err(), "{bad}");
        }
        assert!(r.scope(&Scope::Team("a/b".into())).is_err());
    }

    #[test]
    fn allowlist() {
        let r = roots();
        let base = "https://tfs.example.com/tfs/Default%20Collection";
        let ok = |m: Method, u: &str| check_allowed(&m, &url(u), &r).is_ok();
        assert!(ok(
            Method::GET,
            &format!("{base}/_apis/projects?api-version=7.1")
        ));
        assert!(ok(
            Method::GET,
            &format!("{base}/My%20Project/_apis/wit/fields")
        ));
        assert!(ok(Method::OPTIONS, &format!("{base}/_apis/")));
        assert!(ok(
            Method::POST,
            &format!("{base}/My%20Project/_apis/wit/wiql?api-version=7.1")
        ));
        assert!(ok(
            Method::POST,
            &format!("{base}/My%20Project/_apis/wit/workitemsbatch")
        ));
        // Outside the collection, other origins, credentials, dot segments.
        assert!(!ok(
            Method::GET,
            "https://tfs.example.com/tfs/Other/_apis/projects"
        ));
        assert!(!ok(
            Method::GET,
            "https://tfs.example.com/tfs/Default%20Collection2/_apis"
        ));
        assert!(!ok(Method::GET, &format!("{base}/../Other/_apis")));
        assert!(!ok(Method::GET, &format!("{base}/%2e%2e/Other/_apis")));
        assert!(!ok(
            Method::GET,
            "http://tfs.example.com/tfs/Default%20Collection/_apis"
        ));
        assert!(!ok(
            Method::GET,
            "https://tfs.example.com:8443/tfs/Default%20Collection/_apis"
        ));
        assert!(!ok(
            Method::GET,
            "https://other.example.com/tfs/Default%20Collection/_apis"
        ));
        assert!(!ok(
            Method::GET,
            "https://u:p@tfs.example.com/tfs/Default%20Collection/_apis"
        ));
        assert!(!ok(Method::GET, &format!("{base}/_apis#x")));
        // POST only to the two endpoints.
        assert!(!ok(
            Method::POST,
            &format!("{base}/My%20Project/_apis/wit/workitems/1")
        ));
        assert!(!ok(
            Method::POST,
            &format!("{base}/My%20Project/_apis/wit/wiql/extra")
        ));
        assert!(!ok(Method::POST, &format!("{base}/Other/_apis/wit/wiql")));
        assert!(!ok(Method::POST, &format!("{base}/_apis/wit/wiql")));
        // No other method, anywhere.
        for m in [Method::PUT, Method::PATCH, Method::DELETE, Method::HEAD] {
            assert!(
                !ok(m.clone(), &format!("{base}/My%20Project/_apis/wit/wiql")),
                "{m}"
            );
        }
        // Without a project there is no POST target.
        let no_project = Roots::from_settings(&Settings {
            project: String::new(),
            ..settings()
        })
        .unwrap();
        assert!(check_allowed(
            &Method::POST,
            &url(&format!("{base}/My%20Project/_apis/wit/wiql")),
            &no_project
        )
        .is_err());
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
        assert!(is_version_error(StatusCode::BAD_REQUEST, body));
        assert!(!is_version_error(StatusCode::NOT_FOUND, body));
        assert!(!is_version_error(
            StatusCode::BAD_REQUEST,
            br#"{"message":"TF51005: bad query"}"#
        ));
    }

    #[test]
    fn status_mapping() {
        let code = |s: u16| {
            map_status(StatusCode::from_u16(s).unwrap(), Vec::new())
                .err()
                .map(|e| e.code)
        };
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
            ("sent Basic OmFiYw== to it", "sent Basic <redacted> to it"),
            ("Bearer eyJhbGciOiJIUzI1NiJ9.x.y", "Bearer <redacted>"),
            ("NTLM TlRMTVNTUAABAAAAB4IIog==", "NTLM <redacted>"),
            (
                "https://user:secret@tfs.example.com/tfs?a",
                "https://<redacted>@tfs.example.com/tfs?a",
            ),
            ("the Basic process template", "the Basic process template"),
            (
                "no secrets here: https://tfs.example.com/x",
                "no secrets here: https://tfs.example.com/x",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(redact(input), expected, "{input}");
        }
        let message = map_status(
            StatusCode::BAD_REQUEST,
            br#"{"message":"bad header Authorization: Basic OmFiYw=="}"#.to_vec(),
        )
        .unwrap_err()
        .message;
        assert!(!message.contains("OmFiYw"), "{message}");
    }

    /// Plain-HTTP local server with canned answers: probe once, remember, send the PAT header.
    #[tokio::test]
    async fn probe_is_decided_once_and_pat_header_is_sent() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..3 {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap();
                let request = String::from_utf8_lossy(&buf[..n]).to_string();
                let line = request.lines().next().unwrap().to_string();
                assert!(request.contains("authorization: Basic OmFiYw=="), "{line}");
                let (status, body) = if line.contains("api-version=7.1") {
                    (
                        "400 Bad Request",
                        r#"{"typeKey":"VssVersionOutOfRangeException"}"#,
                    )
                } else {
                    ("200 OK", "{}")
                };
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                socket.write_all(response.as_bytes()).await.unwrap();
                seen.push(line);
            }
            seen
        });
        let settings = Settings {
            server_url: format!("http://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            project: "Atlas".into(),
            allow_http: true,
            ..Settings::default()
        };
        let auth = PatAuthenticator::new(&Secret::new("abc")).unwrap();
        let transport = HttpTransport::new(&settings, &auth).unwrap();
        transport
            .get(&Scope::Project, "wit/fields", &[])
            .await
            .unwrap();
        transport
            .post(PostEndpoint::Wiql, &serde_json::json!({"query": "x"}))
            .await
            .unwrap();
        let seen = server.await.unwrap();
        assert_eq!(
            seen,
            [
                "GET /DefaultCollection/Atlas/_apis/wit/fields?api-version=7.1 HTTP/1.1",
                "GET /DefaultCollection/Atlas/_apis/wit/fields?api-version=7.0 HTTP/1.1",
                "POST /DefaultCollection/Atlas/_apis/wit/wiql?api-version=7.0 HTTP/1.1",
            ]
        );
    }
}
