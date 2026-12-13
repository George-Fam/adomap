//! `Transport` over a `Backend` (security-sensitive). The browser backend (`browser.rs`) wraps
//! `fetch`; everything here is independent of it and unit-tested natively with a fake backend.
//!
//! - Read-only allowlist: a `Backend` receives an `AllowedRequest` and sends only its
//!   `method()` and `url()`. `AllowedRequest::new` (core) is the only way to build one and runs
//!   `check_allowed` on the final URL, `api-version` included. A refused request returns
//!   `ErrorCode::Blocked` before the backend is called.
//! - Auth: `Authorization: Bearer <token>`, a fresh token from the host for every request. On
//!   401 one more fresh token and one retry, then `ErrorCode::Auth`. The token lives only for
//!   the request; every value sent is scrubbed from the error (`scrub_sent`).
//! - `api-version`: `connection.api_version`, probing downward (7.1, 7.0, 6.0, 5.0) when the
//!   server rejects it, decided once per transport. Same semantics as the desktop transport.
//! - Redirects: never followed (`redirect: "manual"`); the opaque answer is an error.
//! - Origin: in a page, the server must be the page's own origin (`PageOrigin`), checked when
//!   the transport is built, so a foreign `server_url` gets no token and no request. The
//!   browser also sends with `mode: "same-origin"`.
use std::future::Future;
use std::sync::Mutex;

use adomap_core::azure_devops::request::{
    api_url, is_version_error, map_status, next_version, proves_version, scrub_sent,
    with_api_version, AllowedRequest, Roots,
};
use adomap_core::azure_devops::transport::{MaybeSend, MaybeSync, PostEndpoint, Scope, Transport};
use adomap_core::domain::error::{AppError, ErrorCode};
use adomap_core::domain::secret::Secret;
use adomap_core::domain::settings::Target;
use url::Url;

/// Attempts per request: the first, and one retry with a fresh token after a 401.
const AUTH_ATTEMPTS: usize = 2;

/// The network side of the transport. Implemented by `browser::BrowserBackend` over `fetch`,
/// and by a fake in the tests.
pub trait Backend: MaybeSend + MaybeSync {
    /// A fresh access token from the host. Used for one request, then dropped.
    fn token(&self) -> impl Future<Output = Result<Secret, AppError>> + MaybeSend;

    /// Sends `request.method()` to `request.url()` with the headers of `request_headers` and
    /// `body`, nothing else. Never follows a redirect. Returns the status and the body.
    fn send(
        &self,
        request: &AllowedRequest,
        authorization: &Secret,
        body: Option<&[u8]>,
    ) -> impl Future<Output = Result<(u16, Vec<u8>), AppError>> + MaybeSend;
}

/// The headers of every request: `Authorization`, `Accept`, and `Content-Type` with a body.
pub fn request_headers(authorization: &Secret, has_body: bool) -> Vec<(&'static str, &str)> {
    let mut headers = vec![
        ("Authorization", authorization.expose()),
        ("Accept", "application/json"),
    ];
    if has_body {
        headers.push(("Content-Type", "application/json"));
    }
    headers
}

/// `Bearer <token>`. The token must be a non-empty run of visible ASCII (a JWT or an opaque
/// token): anything else cannot go in a header. The token is never part of the error.
fn bearer(token: &Secret) -> Result<Secret, AppError> {
    let value = token.expose().trim();
    if value.is_empty() || !value.bytes().all(|b| b.is_ascii_graphic()) {
        return Err(AppError::new(
            ErrorCode::Auth,
            "The host returned an access token that cannot be sent.",
        ));
    }
    Ok(Secret::new(format!("Bearer {value}")))
}

/// Where the module runs, for the origin check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageOrigin<'a> {
    /// In a page or worker: its `location.origin`, e.g. `https://tfs.example.com`.
    Page(&'a str),
    /// Outside a browser (Node, test runners): there is no page origin to compare with.
    NotABrowser,
}

/// The server (from the target) must be the page's own origin: the token from the host is
/// for this server only. Refused before any token is asked for.
pub fn check_page_origin(roots: &Roots, page: PageOrigin<'_>) -> Result<(), AppError> {
    match page {
        PageOrigin::NotABrowser => Ok(()),
        PageOrigin::Page(origin) if roots.collection().origin().ascii_serialization() == origin => {
            Ok(())
        }
        PageOrigin::Page(_) => Err(AppError::new(
            ErrorCode::Blocked,
            "Blocked: the server address must be this page's own origin.",
        )),
    }
}

pub struct FetchTransport<B> {
    backend: B,
    roots: Roots,
    configured_version: String,
    /// `api-version` the server accepted, once known.
    decided_version: Mutex<Option<String>>,
}

impl<B: Backend> FetchTransport<B> {
    pub fn new(target: &Target, backend: B, page: PageOrigin<'_>) -> Result<Self, AppError> {
        let roots = Roots::from_target(target)?;
        check_page_origin(&roots, page)?;
        Ok(FetchTransport {
            backend,
            roots,
            configured_version: target.connection.api_version.trim().to_string(),
            decided_version: Mutex::new(None),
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

    /// Sends with the `api-version` probe. `url` has no `api-version` yet. Every
    /// `Authorization` value sent is removed from the error, should the server echo it back.
    pub(crate) async fn execute(
        &self,
        method: &str,
        url: Url,
        body: Option<&[u8]>,
    ) -> Result<Vec<u8>, AppError> {
        let mut sent = Vec::new();
        let result = self.execute_probing(method, url, body, &mut sent).await;
        result.map_err(|e| scrub_sent(e, &sent))
    }

    async fn execute_probing(
        &self,
        method: &str,
        url: Url,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
    ) -> Result<Vec<u8>, AppError> {
        let decided = self.decided();
        let probing = decided.is_none();
        let mut version = decided.unwrap_or_else(|| self.configured_version.clone());
        loop {
            let full = with_api_version(&url, &version);
            let (status, bytes) = self.send_authenticated(method, full, body, sent).await?;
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
                self.decide(&version);
            }
            return map_status(status, bytes);
        }
    }

    /// One request: a fresh token, and one retry with another fresh token after a 401.
    /// Returns the first non-401 response. Each `Authorization` value sent is added to `sent`.
    async fn send_authenticated(
        &self,
        method: &str,
        url: Url,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
    ) -> Result<(u16, Vec<u8>), AppError> {
        // From here on, only what the allowlist admitted is sent.
        let allowed = AllowedRequest::new(method, url, &self.roots)?;
        for _ in 0..AUTH_ATTEMPTS {
            let authorization = bearer(&self.backend.token().await?)?;
            if !sent.contains(&authorization) {
                sent.push(authorization.clone());
            }
            let (status, bytes) = self.backend.send(&allowed, &authorization, body).await?;
            match status {
                401 => continue,
                // The opaque answer `fetch` gives a redirect under `redirect: "manual"`.
                0 => {
                    return Err(AppError::new(
                        ErrorCode::Unexpected,
                        "The server answered with a redirect, which is not followed. Check the server address.",
                    ))
                }
                _ => return Ok((status, bytes)),
            }
        }
        Err(AppError::new(
            ErrorCode::Auth,
            "The server did not accept the credentials.",
        ))
    }
}

impl<B: Backend> Transport for FetchTransport<B> {
    async fn get(
        &self,
        scope: &Scope,
        resource: &str,
        query: &[(&str, &str)],
    ) -> Result<Vec<u8>, AppError> {
        let root = self.roots.scope(scope)?;
        let url = api_url(&root, resource, query)?;
        self.execute("GET", url, None).await
    }

    async fn post(
        &self,
        endpoint: PostEndpoint,
        body: &serde_json::Value,
    ) -> Result<Vec<u8>, AppError> {
        let mut url = self.roots.collection().clone();
        url.set_path(&self.roots.post_path(endpoint)?);
        let body = serde_json::to_vec(body)
            .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not encode the request."))?;
        self.execute("POST", url, Some(&body)).await
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::collections::VecDeque;
    use std::future::Future;
    use std::pin::pin;
    use std::task::{Context, Poll, Waker};

    use super::*;
    use adomap_core::domain::settings::Connection;

    pub const TOKEN: &str = "synthetic0token0value";
    /// The origin of `target()`.
    pub const PAGE: PageOrigin = PageOrigin::Page("https://tfs.example.com");

    /// Runs a future that never waits (the fake backend answers at once).
    pub fn block_on<F: Future>(future: F) -> F::Output {
        let mut future = pin!(future);
        let mut cx = Context::from_waker(Waker::noop());
        loop {
            if let Poll::Ready(out) = future.as_mut().poll(&mut cx) {
                return out;
            }
        }
    }

    #[derive(Debug, Clone, PartialEq)]
    pub struct Sent {
        pub method: &'static str,
        pub url: String,
        pub authorization: String,
        pub body: Option<String>,
    }

    /// Answers by method and URL instead of from the queue.
    pub type Route = fn(&str, &str) -> (u16, String);

    /// Answers with canned responses, in order (then `200 {}`), and records every send.
    /// Tokens are `TOKEN`, `TOKEN1`, `TOKEN2`, ...
    #[derive(Default)]
    pub struct FakeBackend {
        pub answers: Mutex<VecDeque<(u16, String)>>,
        pub route: Option<Route>,
        pub sent: Mutex<Vec<Sent>>,
        pub tokens: Mutex<usize>,
    }

    impl FakeBackend {
        pub fn answering(answers: &[(u16, &str)]) -> Self {
            FakeBackend {
                answers: Mutex::new(answers.iter().map(|(s, b)| (*s, b.to_string())).collect()),
                ..FakeBackend::default()
            }
        }

        pub fn sent(&self) -> Vec<Sent> {
            self.sent.lock().unwrap().clone()
        }
    }

    impl Backend for &FakeBackend {
        async fn token(&self) -> Result<Secret, AppError> {
            let mut n = self.tokens.lock().unwrap();
            let token = match *n {
                0 => TOKEN.to_string(),
                i => format!("{TOKEN}{i}"),
            };
            *n += 1;
            Ok(Secret::new(token))
        }

        async fn send(
            &self,
            request: &AllowedRequest,
            authorization: &Secret,
            body: Option<&[u8]>,
        ) -> Result<(u16, Vec<u8>), AppError> {
            self.sent.lock().unwrap().push(Sent {
                method: request.method(),
                url: request.url().to_string(),
                authorization: authorization.expose().to_string(),
                body: body.map(|b| String::from_utf8(b.to_vec()).unwrap()),
            });
            let (status, body) = match self.route {
                Some(route) => route(request.method(), request.url().as_str()),
                None => self
                    .answers
                    .lock()
                    .unwrap()
                    .pop_front()
                    .unwrap_or((200, "{}".into())),
            };
            Ok((status, body.into_bytes()))
        }
    }

    pub fn target() -> Target {
        Target {
            connection: Connection {
                server_url: "https://tfs.example.com/tfs".into(),
                collection: "Default Collection".into(),
                ..Connection::default()
            },
            project: "My Project".into(),
            team: String::new(),
        }
    }

    const BASE: &str = "https://tfs.example.com/tfs/Default%20Collection";
    const VERSION_ERROR: &str = r#"{"message":"The requested REST API version of 7.1 is out of range for this server.","typeKey":"VssVersionOutOfRangeException"}"#;

    #[test]
    fn urls_headers_and_every_send_from_an_allowed_request() {
        let fake = FakeBackend::default();
        let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
        block_on(t.get(&Scope::Collection, "projects", &[("$top", "a b")])).unwrap();
        block_on(t.get(&Scope::Team("Team A".into()), "work/teamsettings", &[])).unwrap();
        block_on(t.post(PostEndpoint::Wiql, &serde_json::json!({"query": "q"}))).unwrap();
        block_on(t.post(
            PostEndpoint::WorkItemsBatch,
            &serde_json::json!({"ids": [1]}),
        ))
        .unwrap();
        let sent = fake.sent();
        let urls: Vec<_> = sent.iter().map(|s| (s.method, s.url.as_str())).collect();
        assert_eq!(
            urls,
            [
                (
                    "GET",
                    &*format!("{BASE}/_apis/projects?%24top=a+b&api-version=7.1")
                ),
                (
                    "GET",
                    &*format!(
                        "{BASE}/My%20Project/Team%20A/_apis/work/teamsettings?api-version=7.1"
                    )
                ),
                (
                    "POST",
                    &*format!("{BASE}/My%20Project/_apis/wit/wiql?api-version=7.1")
                ),
                (
                    "POST",
                    &*format!("{BASE}/My%20Project/_apis/wit/workitemsbatch?api-version=7.1")
                ),
            ]
        );
        assert!(sent.iter().all(|s| s.authorization.starts_with("Bearer ")));
        assert_eq!(sent[2].body.as_deref(), Some(r#"{"query":"q"}"#));
        assert_eq!(sent[0].body, None);

        let auth = Secret::new("Bearer x");
        assert_eq!(
            request_headers(&auth, true),
            [
                ("Authorization", "Bearer x"),
                ("Accept", "application/json"),
                ("Content-Type", "application/json"),
            ]
        );
        assert_eq!(request_headers(&auth, false).len(), 2);
    }

    #[test]
    fn refused_method_or_path_is_blocked_before_any_send() {
        let fake = FakeBackend::default();
        let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
        let url = |s: &str| Url::parse(s).unwrap();
        let wiql = url(&format!("{BASE}/My%20Project/_apis/wit/wiql"));
        let refused = [
            ("DELETE", wiql.clone()),
            ("PATCH", wiql.clone()),
            ("PUT", wiql.clone()),
            ("post", wiql.clone()),
            (
                "POST",
                url(&format!("{BASE}/My%20Project/_apis/wit/workitems/1")),
            ),
            ("POST", url(&format!("{BASE}/_apis/projects"))),
            (
                "GET",
                url("https://tfs.example.com/tfs/Other/_apis/projects"),
            ),
            (
                "GET",
                url("https://other.example.com/tfs/Default%20Collection/_apis"),
            ),
            (
                "GET",
                url("http://tfs.example.com/tfs/Default%20Collection/_apis"),
            ),
        ];
        for (method, url) in refused {
            let err = block_on(t.execute(method, url.clone(), None)).unwrap_err();
            assert_eq!(err.code, ErrorCode::Blocked, "{method} {url}");
        }
        assert!(fake.sent().is_empty());
        assert_eq!(*fake.tokens.lock().unwrap(), 0, "no token asked for");
    }

    #[test]
    fn server_must_be_the_page_origin() {
        let fake = FakeBackend::default();
        for page in [
            "https://other.example.com",
            "http://tfs.example.com",
            "https://tfs.example.com:8443",
            "null",
            "",
        ] {
            let err = FetchTransport::new(&target(), &fake, PageOrigin::Page(page))
                .err()
                .unwrap();
            assert_eq!(err.code, ErrorCode::Blocked, "{page}");
        }
        // Default port and case are normalised by the URL parser.
        let mut s = target();
        s.connection.server_url = "https://TFS.example.com:443/tfs".into();
        assert!(FetchTransport::new(&s, &fake, PAGE).is_ok());
        assert!(FetchTransport::new(&target(), &fake, PageOrigin::NotABrowser).is_ok());
        assert!(fake.sent().is_empty());
        assert_eq!(*fake.tokens.lock().unwrap(), 0);
    }

    #[test]
    fn api_version_is_probed_downward_and_decided_once() {
        // 25H2 answers an unknown version with 400 VssVersionOutOfRangeException.
        let fake = FakeBackend::answering(&[(400, VERSION_ERROR), (404, "{}")]);
        let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
        let err = block_on(t.get(&Scope::Project, "wit/fields", &[])).unwrap_err();
        assert_eq!(err.code, ErrorCode::NotFound);
        block_on(t.post(PostEndpoint::Wiql, &serde_json::json!({}))).unwrap();
        let versions: Vec<_> = fake
            .sent()
            .iter()
            .map(|s| s.url.rsplit_once("api-version=").unwrap().1.to_string())
            .collect();
        assert_eq!(versions, ["7.1", "7.0", "7.0"]);

        // A configured version above the known ones walks down to 7.1; the bottom fails.
        let fake = FakeBackend::answering(&[(400, VERSION_ERROR); 6]);
        let mut s = target();
        s.connection.api_version = "99.0".into();
        let t = FetchTransport::new(&s, &fake, PAGE).unwrap();
        let err = block_on(t.get(&Scope::Project, "wit/fields", &[])).unwrap_err();
        assert_eq!(err.code, ErrorCode::Unexpected);
        assert!(err.message.contains("5.0"), "{}", err.message);
        let versions: Vec<_> = fake
            .sent()
            .iter()
            .map(|s| s.url.rsplit_once("api-version=").unwrap().1.to_string())
            .collect();
        assert_eq!(versions, ["99.0", "7.1", "7.0", "6.0", "5.0"]);

        // A 401 or 5xx proves nothing: the next request probes again.
        let fake = FakeBackend::answering(&[(503, ""), (400, VERSION_ERROR), (200, "{}")]);
        let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
        assert!(block_on(t.get(&Scope::Project, "wit/fields", &[])).is_err());
        block_on(t.get(&Scope::Project, "wit/fields", &[])).unwrap();
        assert_eq!(t.decided().as_deref(), Some("7.0"));
    }

    #[test]
    fn status_mapping_and_401_retry_with_a_fresh_token() {
        let get = |answers: &[(u16, &str)]| {
            let fake = FakeBackend::answering(answers);
            let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
            let result = block_on(t.get(&Scope::Project, "wit/fields", &[]));
            (result, fake.sent())
        };
        // 401, then success with the second, fresh token.
        let (result, sent) = get(&[(401, ""), (200, "[1]")]);
        assert_eq!(result.unwrap(), b"[1]");
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0].authorization, format!("Bearer {TOKEN}"));
        assert_eq!(sent[1].authorization, format!("Bearer {TOKEN}1"));
        assert_eq!(sent[0].url, sent[1].url);
        // 401 twice: one retry only, then Auth.
        let (result, sent) = get(&[(401, ""), (401, ""), (200, "{}")]);
        assert_eq!(result.unwrap_err().code, ErrorCode::Auth);
        assert_eq!(sent.len(), 2);
        for (status, code) in [
            (203, ErrorCode::Auth),
            (403, ErrorCode::Forbidden),
            (404, ErrorCode::NotFound),
            (500, ErrorCode::Server),
            (503, ErrorCode::Server),
            (0, ErrorCode::Unexpected),
            (302, ErrorCode::Unexpected),
        ] {
            let (result, sent) = get(&[(status, "")]);
            assert_eq!(result.unwrap_err().code, code, "{status}");
            assert_eq!(sent.len(), 1, "{status}");
        }
    }

    #[test]
    fn no_token_text_in_any_error() {
        // The server echoes the token back bare and with its scheme.
        let echo = format!(
            r#"{{"message":"token {TOKEN} rejected; header Bearer {TOKEN}1; raw {TOKEN}1"}}"#
        );
        for answers in [
            vec![(400, echo.as_str())],
            vec![(401, ""), (400, echo.as_str())],
            vec![(401, echo.as_str()), (401, echo.as_str())],
        ] {
            let fake = FakeBackend::answering(&answers);
            let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
            let err = block_on(t.get(&Scope::Project, "wit/fields", &[])).unwrap_err();
            let text = format!("{err:?} {err}");
            assert!(!text.contains(TOKEN), "{text}");
        }

        // A token that cannot go in a header: refused without echoing it.
        for bad in ["", "  ", "a\nb", "tök", "a b"] {
            let err = bearer(&Secret::new(bad)).unwrap_err();
            assert_eq!(err.code, ErrorCode::Auth);
            if !bad.trim().is_empty() {
                assert!(!err.message.contains(bad), "{bad}");
            }
        }
        assert_eq!(
            bearer(&Secret::new(" ab.c ")).unwrap().expose(),
            "Bearer ab.c"
        );
    }
}
