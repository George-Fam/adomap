use std::future::Future;
use std::time::Duration;

use adomap_core::azure_devops::request::{
    self, AllowedRequest, ApiVersion, Roots, SendAuthenticated,
};
use adomap_core::azure_devops::throttle::Reply;
use adomap_core::azure_devops::transport::{MaybeSend, MaybeSync, PostEndpoint, Scope, Transport};
use adomap_core::domain::error::{AppError, ErrorCode};
use adomap_core::domain::secret::Secret;
use adomap_core::domain::settings::{is_services_host, Target};

// First attempt plus one retry with a fresh token after a 401.
const AUTH_ATTEMPTS: usize = 2;

pub trait Backend: MaybeSend + MaybeSync {
    fn token(&self) -> impl Future<Output = Result<Secret, AppError>> + MaybeSend;

    // Must send only `request.method()` and `request.url()`, and never follow redirects.
    fn send(
        &self,
        request: &AllowedRequest,
        authorization: &Secret,
        body: Option<&[u8]>,
    ) -> impl Future<Output = Result<Reply, AppError>> + MaybeSend;

    fn sleep(&self, duration: Duration) -> impl Future<Output = ()> + MaybeSend;

    fn now_unix_ms(&self) -> u64;
}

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

// Reject anything outside visible ASCII so header injection fails closed without echoing the token.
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PageOrigin<'a> {
    Page(&'a str),
    Sandboxed(&'a str),
    NotABrowser,
}

impl<'a> PageOrigin<'a> {
    fn served_from(self) -> Option<&'a str> {
        match self {
            PageOrigin::Page(origin) | PageOrigin::Sandboxed(origin) => Some(origin),
            PageOrigin::NotABrowser => None,
        }
    }
}

const MARKETPLACE_CDN_SUFFIX: &str = ".gallerycdn.vsassets.io";

pub fn is_marketplace_cdn_origin(origin: &str) -> bool {
    let Some(host) = origin.strip_prefix("https://") else {
        return false;
    };
    let Some(publisher) = host.strip_suffix(MARKETPLACE_CDN_SUFFIX) else {
        return false;
    };
    !publisher.is_empty()
        && !publisher.starts_with('-')
        && !publisher.ends_with('-')
        && publisher
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FetchMode {
    SameOrigin,
    Cors,
}

// Default to `SameOrigin` so the browser itself blocks foreign origins. Use `Cors` only for
// the Services CDN exception, or for a sandboxed frame without `allow-same-origin` (opaque
// origin `"null"`, where `SameOrigin` is always refused) requesting the origin that served it.
pub fn fetch_mode(page: PageOrigin<'_>, request_origin: &str) -> FetchMode {
    match page.served_from() {
        Some(origin)
            if origin != request_origin
                && is_marketplace_cdn_origin(origin)
                && is_services_host(request_origin) =>
        {
            FetchMode::Cors
        }
        Some(origin) if matches!(page, PageOrigin::Sandboxed(_)) && origin == request_origin => {
            FetchMode::Cors
        }
        _ => FetchMode::SameOrigin,
    }
}

// The host token is scoped to this server, so block foreign origins before requesting a token.
// Exception: Azure DevOps Services serves extension pages from the Marketplace CDN, which
// must reach `dev.azure.com/<org>` or `<org>.visualstudio.com/<collection>`.
pub fn check_page_origin(roots: &Roots, page: PageOrigin<'_>) -> Result<(), AppError> {
    let collection = roots.collection();
    let collection_origin = collection.origin().ascii_serialization();
    match page.served_from() {
        None => Ok(()),
        Some(origin) if collection_origin == origin => Ok(()),
        Some(origin)
            if is_marketplace_cdn_origin(origin)
                && is_services_host(&collection_origin)
                && collection
                    .path_segments()
                    .is_some_and(|s| s.filter(|s| !s.is_empty()).count() == 1) =>
        {
            Ok(())
        }
        // CDN pages have no Server Public URL to point the user to.
        Some(origin) if is_marketplace_cdn_origin(origin) => Err(AppError::new(
            ErrorCode::Blocked,
            "Blocked: from Azure DevOps Services, only dev.azure.com or <organization>.visualstudio.com can be reached.",
        )),
        // Both values are origins only (never a path, query, or userinfo).
        Some(origin) => Err(AppError::new(
            ErrorCode::Blocked,
            format!(
                "You opened Azure DevOps at {origin}, but its Public URL is {collection_origin}. Open Azure DevOps at {collection_origin}, or ask an admin to update the Public URL."
            ),
        )),
    }
}

pub struct FetchTransport<B> {
    backend: B,
    roots: Roots,
    version: ApiVersion,
}

impl<B: Backend> FetchTransport<B> {
    pub fn new(target: &Target, backend: B, page: PageOrigin<'_>) -> Result<Self, AppError> {
        let roots = Roots::from_target(target)?;
        check_page_origin(&roots, page)?;
        Ok(FetchTransport {
            backend,
            roots,
            version: ApiVersion::new(&target.connection),
        })
    }
}

impl<B: Backend> SendAuthenticated for FetchTransport<B> {
    fn roots(&self) -> &Roots {
        &self.roots
    }

    fn api_version(&self) -> &ApiVersion {
        &self.version
    }

    async fn send_authenticated(
        &self,
        allowed: &AllowedRequest,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
    ) -> Result<Reply, AppError> {
        for _ in 0..AUTH_ATTEMPTS {
            let authorization = bearer(&self.backend.token().await?)?;
            if !sent.contains(&authorization) {
                sent.push(authorization.clone());
            }
            let reply = self.backend.send(allowed, &authorization, body).await?;
            match reply.status {
                401 => continue,
                // The opaque answer `fetch` gives a redirect under `redirect: "manual"`. Its
                // headers are hidden: it may be a sign-in redirect (Azure DevOps Services
                // answers a missing or expired token so) or a wrong address.
                0 => {
                    return Err(AppError::new(
                        ErrorCode::Unexpected,
                        "The server answered with a redirect, which is not followed. The token may be missing, invalid or expired, or the server address may be wrong.",
                    ))
                }
                _ => return Ok(reply),
            }
        }
        Err(AppError::new(
            ErrorCode::Auth,
            "The server did not accept the credentials.",
        ))
    }

    async fn sleep(&self, duration: Duration) {
        self.backend.sleep(duration).await;
    }

    fn now_unix_ms(&self) -> u64 {
        self.backend.now_unix_ms()
    }
}

impl<B: Backend> Transport for FetchTransport<B> {
    async fn get(
        &self,
        scope: &Scope,
        resource: &str,
        query: &[(&str, &str)],
    ) -> Result<Vec<u8>, AppError> {
        request::get(self, scope, resource, query).await
    }

    async fn get_preview(
        &self,
        scope: &Scope,
        resource: &str,
        query: &[(&str, &str)],
    ) -> Result<Vec<u8>, AppError> {
        request::get_preview(self, scope, resource, query).await
    }

    async fn post(
        &self,
        endpoint: PostEndpoint,
        body: &serde_json::Value,
    ) -> Result<Vec<u8>, AppError> {
        request::post(self, endpoint, body).await
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use std::collections::VecDeque;
    use std::future::Future;
    use std::pin::pin;
    use std::sync::Mutex;
    use std::task::{Context, Poll, Waker};

    use super::*;
    use adomap_core::azure_devops::throttle::RateHeaders;
    use adomap_core::domain::settings::Connection;
    use url::Url;

    pub const TOKEN: &str = "synthetic0token0value";
    pub const PAGE: PageOrigin = PageOrigin::Page("https://tfs.example.com");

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

    pub type Route = fn(&str, &str) -> (u16, String);

    #[derive(Default)]
    pub struct FakeBackend {
        pub answers: Mutex<VecDeque<(u16, String)>>,
        pub route: Option<Route>,
        pub sent: Mutex<Vec<Sent>>,
        pub tokens: Mutex<usize>,
        pub rate: Mutex<VecDeque<RateHeaders>>,
        pub sleeps: Mutex<Vec<Duration>>,
        pub challenge: bool,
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
        ) -> Result<Reply, AppError> {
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
            let rate = self.rate.lock().unwrap().pop_front().unwrap_or_default();
            Ok(Reply::new(status, body.into_bytes())
                .with_rate(rate)
                .with_challenge(self.challenge))
        }

        async fn sleep(&self, duration: Duration) {
            self.sleeps.lock().unwrap().push(duration);
        }

        fn now_unix_ms(&self) -> u64 {
            1_797_681_600_000
        }
    }

    pub fn target() -> Target {
        target_in("Default Collection")
    }

    // `throttle::gate_for` is shared per collection process-wide; throttling tests use a distinct collection to avoid contention.
    pub fn target_in(collection: &str) -> Target {
        let connection = Connection {
            server_url: "https://tfs.example.com/tfs".into(),
            collection: collection.into(),
            ..Connection::default()
        };
        Target::new(connection, "My Project")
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
            let err = block_on(request::execute(&t, method, url.clone(), None)).unwrap_err();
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
            for page_origin in [PageOrigin::Page(page), PageOrigin::Sandboxed(page)] {
                let err = FetchTransport::new(&target(), &fake, page_origin)
                    .err()
                    .unwrap();
                assert_eq!(err.code, ErrorCode::Blocked, "{page_origin:?}");
                assert_eq!(
                    err.message,
                    format!("You opened Azure DevOps at {page}, but its Public URL is https://tfs.example.com. Open Azure DevOps at https://tfs.example.com, or ask an admin to update the Public URL."),
                );
            }
        }
        assert!(FetchTransport::new(
            &target(),
            &fake,
            PageOrigin::Sandboxed("https://tfs.example.com")
        )
        .is_ok());
        let mut s = target();
        s.connection.server_url = "https://tfs.example.com:8443/tfs".into();
        let err = FetchTransport::new(&s, &fake, PAGE).err().unwrap();
        assert_eq!(
            err.message,
            "You opened Azure DevOps at https://tfs.example.com, but its Public URL is https://tfs.example.com:8443. Open Azure DevOps at https://tfs.example.com:8443, or ask an admin to update the Public URL.",
        );
        let mut s = target();
        s.connection.server_url = "https://TFS.example.com:443/tfs".into();
        assert!(FetchTransport::new(&s, &fake, PAGE).is_ok());
        assert!(FetchTransport::new(&target(), &fake, PageOrigin::NotABrowser).is_ok());
        assert!(fake.sent().is_empty());
        assert_eq!(*fake.tokens.lock().unwrap(), 0);
    }

    fn services_target(server_url: &str, collection: &str) -> Target {
        let mut s = target();
        s.connection.server_url = server_url.into();
        s.connection.collection = collection.into();
        s
    }

    const CDN: PageOrigin = PageOrigin::Page("https://examplepub.gallerycdn.vsassets.io");

    #[test]
    fn marketplace_cdn_page_may_reach_services_only() {
        let fake = FakeBackend::default();
        assert!(FetchTransport::new(&target(), &fake, PAGE).is_ok());
        let dev = services_target("https://dev.azure.com", "example-org");
        assert!(
            FetchTransport::new(&dev, &fake, PageOrigin::Page("https://dev.azure.com")).is_ok()
        );
        assert!(FetchTransport::new(&dev, &fake, CDN).is_ok());
        let legacy = services_target("https://example-org.visualstudio.com", "DefaultCollection");
        assert!(FetchTransport::new(&legacy, &fake, CDN).is_ok());
        assert!(FetchTransport::new(
            &legacy,
            &fake,
            PageOrigin::Page("https://pub-1.gallerycdn.vsassets.io")
        )
        .is_ok());

        let refused: Vec<(Target, PageOrigin)> = vec![
            (target(), CDN),
            (
                services_target("https://dev.azure.com.evil.example", "o"),
                CDN,
            ),
            (
                services_target("https://evil.example/dev.azure.com", "o"),
                CDN,
            ),
            (services_target("https://a.b.visualstudio.com", "c"), CDN),
            (services_target("https://dev.azure.com:8443", "o"), CDN),
            (services_target("https://dev.azure.com/extra", "o"), CDN),
            (dev.clone(), PageOrigin::Page("https://other.example.com")),
            (
                dev.clone(),
                PageOrigin::Page("https://example-org.visualstudio.com"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://gallerycdn.vsassets.io.evil.com"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://pub.gallerycdn.vsassets.io.evil.com"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://evilgallerycdn.vsassets.io"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://gallerycdn.vsassets.io"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://.gallerycdn.vsassets.io"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://a.b.gallerycdn.vsassets.io"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://pub.gallery.vsassets.io"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("http://pub.gallerycdn.vsassets.io"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://pub.gallerycdn.vsassets.io:8443"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://PUB.gallerycdn.vsassets.io"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://-pub.gallerycdn.vsassets.io"),
            ),
            (
                dev.clone(),
                PageOrigin::Page("https://u@pub.gallerycdn.vsassets.io"),
            ),
        ];
        for (t, page) in &refused {
            let err = FetchTransport::new(t, &fake, *page).err().unwrap();
            assert_eq!(
                err.code,
                ErrorCode::Blocked,
                "{page:?} {}",
                t.connection.server_url
            );
            let PageOrigin::Page(origin) = page else {
                unreachable!()
            };
            assert_eq!(
                err.message.contains("Public URL"),
                !is_marketplace_cdn_origin(origin),
                "{origin}: {}",
                err.message
            );
        }
        assert!(fake.sent().is_empty());
        assert_eq!(*fake.tokens.lock().unwrap(), 0);
    }

    const SANDBOXED: PageOrigin = PageOrigin::Sandboxed("https://tfs.example.com");

    #[test]
    fn fetch_mode_is_cors_only_from_the_cdn_to_services_or_a_sandboxed_page_to_its_own_origin() {
        assert_eq!(fetch_mode(CDN, "https://dev.azure.com"), FetchMode::Cors);
        assert_eq!(
            fetch_mode(SANDBOXED, "https://tfs.example.com"),
            FetchMode::Cors
        );
        assert_eq!(
            fetch_mode(
                PageOrigin::Sandboxed("https://examplepub.gallerycdn.vsassets.io"),
                "https://dev.azure.com"
            ),
            FetchMode::Cors
        );
        assert_eq!(
            fetch_mode(CDN, "https://example-org.visualstudio.com"),
            FetchMode::Cors
        );
        for (page, origin) in [
            (PAGE, "https://tfs.example.com"),
            (CDN, "https://tfs.example.com"),
            (PAGE, "https://dev.azure.com"),
            (
                PageOrigin::Page("https://dev.azure.com"),
                "https://dev.azure.com",
            ),
            (PageOrigin::NotABrowser, "https://dev.azure.com"),
            (SANDBOXED, "https://other.example.com"),
            (SANDBOXED, "http://tfs.example.com"),
            (SANDBOXED, "https://tfs.example.com:8443"),
            (
                PageOrigin::Sandboxed("https://dev.azure.com"),
                "https://example-org.visualstudio.com",
            ),
        ] {
            assert_eq!(
                fetch_mode(page, origin),
                FetchMode::SameOrigin,
                "{page:?} {origin}"
            );
        }
    }

    #[test]
    fn api_version_is_probed_downward_and_decided_once() {
        // Azure DevOps Server 25H2 answers an unknown version with 400 VssVersionOutOfRangeException.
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

        // A 401 or 5xx does not settle the API version; the next request probes again.
        let fake = FakeBackend::answering(&[(503, ""), (400, VERSION_ERROR), (200, "{}")]);
        let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
        assert!(block_on(t.get(&Scope::Project, "wit/fields", &[])).is_err());
        block_on(t.get(&Scope::Project, "wit/fields", &[])).unwrap();
        assert_eq!(t.api_version().decided().as_deref(), Some("7.0"));
    }

    #[test]
    fn status_mapping_and_401_retry_with_a_fresh_token() {
        let get = |answers: &[(u16, &str)]| {
            let fake = FakeBackend::answering(answers);
            let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
            let result = block_on(t.get(&Scope::Project, "wit/fields", &[]));
            (result, fake.sent())
        };
        let (result, sent) = get(&[(401, ""), (200, "[1]")]);
        assert_eq!(result.unwrap(), b"[1]");
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0].authorization, format!("Bearer {TOKEN}"));
        assert_eq!(sent[1].authorization, format!("Bearer {TOKEN}1"));
        assert_eq!(sent[0].url, sent[1].url);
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
        // Azure DevOps Services answers a wrong token with a 302 and WWW-Authenticate; map to Auth without following.
        let fake = FakeBackend {
            challenge: true,
            ..FakeBackend::answering(&[(302, "<html></html>")])
        };
        let t = FetchTransport::new(&target(), &fake, PAGE).unwrap();
        let err = block_on(t.get(&Scope::Project, "wit/fields", &[])).unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);
        assert!(err
            .message
            .starts_with("The token is missing, invalid or expired"));
        assert_eq!(fake.sent().len(), 1);
    }

    #[test]
    fn no_token_text_in_any_error() {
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

    #[test]
    fn throttled_answer_waits_on_the_backend_timer_then_retries() {
        let fake = FakeBackend::answering(&[(429, "{}"), (200, r#"{"value":[]}"#)]);
        *fake.rate.lock().unwrap() = [RateHeaders {
            retry_after: Some("3".into()),
            ..RateHeaders::default()
        }]
        .into();
        let t = FetchTransport::new(&target_in("Throttle Collection"), &fake, PAGE).unwrap();
        let body = block_on(t.get(&Scope::Collection, "projects", &[])).unwrap();
        assert_eq!(body, br#"{"value":[]}"#);
        assert_eq!(*fake.sleeps.lock().unwrap(), [Duration::from_secs(3)]);
        let sent = fake.sent();
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0].url, sent[1].url);
        assert_ne!(sent[0].authorization, sent[1].authorization);
    }
}
