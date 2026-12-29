//! Native HTTP transport: TLS is always verified, redirects are never followed, and tokens, Authorization headers, and URLs with credentials must never be logged.

use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, WWW_AUTHENTICATE};
use reqwest::{Method, StatusCode, Url};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::{is_services_host, AuthKind, Target};
use crate::infra::trace::{self, Exchange, Names, Request, Tracer};
use crate::services::ports::Authenticator;

use super::request::{
    self, network_error, short_detail, with_detail, AllowedRequest, ApiVersion, NetworkFailure,
    Roots, SendAuthenticated,
};
use super::transport::{PostEndpoint, Scope, Transport};
use adomap_core::azure_devops::throttle::{RateHeaders, Reply};

// NTLM needs two challenge/response rounds after the initial request.
const MAX_AUTH_ROUNDS: usize = 3;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
const MAX_CA_FILE_BYTES: u64 = 1024 * 1024;

// Returns raw error text; callers must pass it through `request::network_error` or `short_detail` to redact it.
fn innermost_cause(err: &(dyn std::error::Error + 'static)) -> String {
    let mut last = None;
    let mut current = err.source();
    while let Some(e) = current {
        last = Some(e.to_string());
        current = e.source();
    }
    last.unwrap_or_default()
}

// Reqwest wraps TLS errors in `io::Error` whose `source()` skips the inner error, so unwrap `get_ref()` too.
fn find_rustls_error<'e>(err: &'e (dyn std::error::Error + 'static)) -> Option<&'e rustls::Error> {
    let mut current = Some(err);
    while let Some(e) = current {
        if let Some(tls) = e.downcast_ref::<rustls::Error>() {
            return Some(tls);
        }
        if let Some(inner) = e
            .downcast_ref::<std::io::Error>()
            .and_then(std::io::Error::get_ref)
        {
            if let Some(tls) = find_rustls_error(inner) {
                return Some(tls);
            }
        }
        current = e.source();
    }
    None
}

// Built from the error type only, never its text.
fn tls_reason(err: &rustls::Error) -> &'static str {
    use rustls::{CertificateError as C, Error as E};
    match err {
        E::InvalidCertificate(cert) => match cert {
            C::UnknownIssuer => "the certificate is not issued by a trusted authority",
            C::Expired | C::ExpiredContext { .. } => "the certificate has expired",
            C::NotValidYet | C::NotValidYetContext { .. } => "the certificate is not valid yet",
            C::NotValidForName | C::NotValidForNameContext { .. } => {
                "the certificate does not match the server name"
            }
            C::Revoked => "the certificate has been revoked",
            C::InvalidPurpose | C::InvalidPurposeContext { .. } => {
                "the certificate is not meant for a server"
            }
            _ => "the certificate was rejected",
        },
        E::NoCertificatesPresented => "the server sent no certificate",
        E::AlertReceived(_) => "the server ended the handshake",
        E::PeerIncompatible(_) => "no TLS version or cipher in common with the server",
        E::InvalidMessage(_)
        | E::InappropriateMessage { .. }
        | E::InappropriateHandshakeMessage { .. } => {
            "the server did not answer with TLS (plain HTTP or wrong port?)"
        }
        _ => "the TLS handshake failed",
    }
}

fn map_reqwest_error(err: reqwest::Error) -> AppError {
    let err = err.without_url();
    if let Some(tls) = find_rustls_error(&err) {
        return AppError::new(
            ErrorCode::Tls,
            format!(
                "The secure connection to the server failed: {}. Check the server address and the CA certificate setting.",
                tls_reason(tls)
            ),
        );
    }
    let detail = innermost_cause(&err);
    if err.is_timeout() {
        network_error(NetworkFailure::Timeout, &detail)
    } else if err.is_builder() {
        AppError::new(
            ErrorCode::Unexpected,
            with_detail("Invalid request.", &detail),
        )
    } else if err.is_connect() {
        network_error(NetworkFailure::Connect, &detail)
    } else {
        network_error(NetworkFailure::Broken, &detail)
    }
}

// Reject non-regular files and cap reads so a FIFO or `/dev/zero` cannot hang or exhaust memory.
fn read_ca_file(path: &std::path::Path) -> Result<Vec<u8>, AppError> {
    use std::io::Read;
    let unreadable = || AppError::new(ErrorCode::Tls, "Could not read the CA certificate file.");
    let too_big = || {
        AppError::new(
            ErrorCode::Tls,
            "The CA certificate setting must name a PEM file of at most 1 MiB.",
        )
    };
    // Checked before opening: opening a FIFO for reading blocks.
    let meta = std::fs::metadata(path).map_err(|_| unreadable())?;
    if !meta.is_file() || meta.len() > MAX_CA_FILE_BYTES {
        return Err(too_big());
    }
    let file = std::fs::File::open(path).map_err(|_| unreadable())?;
    let mut pem = Vec::new();
    // The limit also holds if the file grows or is swapped after the check.
    file.take(MAX_CA_FILE_BYTES + 1)
        .read_to_end(&mut pem)
        .map_err(|_| unreadable())?;
    if pem.len() as u64 > MAX_CA_FILE_BYTES {
        return Err(too_big());
    }
    Ok(pem)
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

struct ClientConfig {
    allow_http: bool,
    ca_certs: Vec<reqwest::Certificate>,
    // IIS refuses Negotiate/NTLM over HTTP/2; connection-bound auth needs HTTP/1.1, one connection, and TLS peer info.
    connection_bound: bool,
    #[cfg(test)]
    proxy: Option<String>,
}

impl ClientConfig {
    fn build(&self) -> Result<reqwest::Client, AppError> {
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .https_only(!self.allow_http)
            .user_agent(concat!("adomap/", env!("CARGO_PKG_VERSION")));
        if !self.ca_certs.is_empty() {
            builder = builder.tls_certs_merge(self.ca_certs.iter().cloned());
        }
        #[cfg(test)]
        if let Some(proxy) = &self.proxy {
            builder = builder.proxy(reqwest::Proxy::all(proxy.as_str()).expect("a proxy URL"));
        }
        if self.connection_bound {
            builder = builder
                .http1_only()
                .pool_max_idle_per_host(1)
                .tls_info(true);
        }
        builder.build().map_err(|e| {
            AppError::new(
                ErrorCode::Tls,
                format!(
                    "Could not set up secure connections: {}",
                    short_detail(&innermost_cause(&e.without_url()))
                ),
            )
        })
    }
}

fn peer_certificate(response: &reqwest::Response) -> Option<Vec<u8>> {
    response
        .extensions()
        .get::<reqwest::tls::TlsInfo>()
        .and_then(|info| info.peer_certificate())
        .map(<[u8]>::to_vec)
}

// Parsed locally rather than importing the auth adapter to keep adapters decoupled.
fn challenge_tokens(values: &[String]) -> Vec<String> {
    values
        .iter()
        .flat_map(|v| v.split(','))
        .filter_map(|part| part.trim().split_once([' ', '\t']))
        .map(|(_, token)| token.trim().to_string())
        .filter(|token| !token.is_empty())
        .collect()
}

fn www_authenticate(response: &reqwest::Response) -> Vec<String> {
    response
        .headers()
        .get_all(WWW_AUTHENTICATE)
        .iter()
        .filter_map(|v| v.to_str().ok().map(str::to_string))
        .collect()
}

pub struct HttpTransport<'a> {
    client: reqwest::Client,
    config: ClientConfig,
    roots: Roots,
    host: String,
    version: ApiVersion,
    auth: &'a dyn Authenticator,
    trace: Option<Arc<Tracer>>,
    trace_names: Names,
}

impl<'a> HttpTransport<'a> {
    pub fn new(target: &Target, auth: &'a dyn Authenticator) -> Result<Self, AppError> {
        let roots = Roots::from_target(target)?;
        let connection = &target.connection;
        let windows = connection.auth == AuthKind::Windows;
        // Windows sign-in over plain HTTP has no TLS server identity and no channel binding,
        // and NTLM gives no mutual authentication: refused before any request or context.
        if windows && roots.collection().scheme() != "https" {
            return Err(AppError::new(
                ErrorCode::InvalidInput,
                "Sign-in without a token needs HTTPS. Use an https:// server address, or a personal access token.",
            ));
        }
        // Security: Entra Bearer tokens only go to Azure DevOps Services over HTTPS;
        // `services_https_only()` overrides `connection.auth` if settings changed mid-flight.
        let entra = connection.auth == AuthKind::Entra || auth.services_https_only();
        if entra && !is_services_host(roots.collection().as_str()) {
            return Err(AppError::new(
                ErrorCode::Blocked,
                "Entra ID sign-in is for Azure DevOps Services over HTTPS only (https://dev.azure.com or https://<organization>.visualstudio.com). Change the server address in Settings, or use a personal access token for this server.",
            ));
        }
        let host = roots
            .collection()
            .host_str()
            .unwrap_or_default()
            .to_string();
        let ca_path = connection.ca_cert_path.trim();
        let ca_certs = if ca_path.is_empty() {
            Vec::new()
        } else {
            let pem = read_ca_file(std::path::Path::new(ca_path))?;
            reqwest::Certificate::from_pem_bundle(&pem)
                .ok()
                .filter(|c| !c.is_empty())
                .ok_or_else(|| {
                    AppError::new(
                        ErrorCode::Tls,
                        "The CA certificate file holds no PEM certificate.",
                    )
                })?
        };
        let config = ClientConfig {
            // Windows and Entra ID sign-in: HTTPS only, also in the client.
            allow_http: connection.allow_http && !windows && !entra,
            ca_certs,
            connection_bound: windows,
            #[cfg(test)]
            proxy: None,
        };
        let client = config.build()?;
        let trace_names = Names::new(&roots, target);
        Ok(HttpTransport {
            client,
            config,
            roots,
            host,
            version: ApiVersion::new(connection),
            auth,
            trace: trace::active(),
            trace_names,
        })
    }

    fn traced_request<'r>(&'r self, method: &'r str, url: &'r Url) -> Request<'r> {
        Request {
            method,
            url,
            names: &self.trace_names,
        }
    }

    #[cfg(test)]
    fn with_trace(mut self, tracer: Arc<Tracer>) -> Self {
        self.trace = Some(tracer);
        self
    }

    #[cfg(test)]
    fn with_proxy(mut self, proxy: &str) -> Self {
        self.config.proxy = Some(proxy.to_string());
        self.client = self.config.build().unwrap();
        self
    }
}

impl SendAuthenticated for HttpTransport<'_> {
    fn roots(&self) -> &Roots {
        &self.roots
    }

    fn api_version(&self) -> &ApiVersion {
        &self.version
    }

    fn refused(&self, method: &str, url: &Url, err: &AppError, sent: &[Secret]) {
        if let Some(t) = &self.trace {
            t.record_error(&self.traced_request(method, url), 0, None, err, sent);
        }
    }

    async fn send_authenticated(
        &self,
        allowed: &AllowedRequest,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
    ) -> Result<Reply, AppError> {
        let failed = |err: AppError, sent: &[Secret]| {
            if let Some(t) = &self.trace {
                let request = self.traced_request(allowed.method(), allowed.url());
                t.record_error(&request, 0, None, &err, sent);
            }
            err
        };
        self.auth.renew(None).await.map_err(|e| failed(e, sent))?;
        let mut credential = None;
        let first = self.send_once(allowed, body, sent, &mut credential).await;
        let refused = match &first {
            Err(e) => e.code == ErrorCode::Auth,
            Ok(reply) => (300..400).contains(&reply.status) && reply.challenged,
        };
        let Some(rejected) = credential.filter(|_| refused) else {
            return first;
        };
        match self.auth.renew(Some(&rejected)).await {
            Ok(true) => self.send_once(allowed, body, sent, &mut None).await,
            Ok(false) => first,
            Err(e) => Err(failed(e, sent)),
        }
    }

    async fn sleep(&self, duration: Duration) {
        tokio::time::sleep(duration).await;
    }

    fn now_unix_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }

    fn waiting(
        &self,
        request: &AllowedRequest,
        status: u16,
        wait: Duration,
        retry: Option<usize>,
        sent: &[Secret],
    ) {
        if let Some(t) = &self.trace {
            let request = self.traced_request(request.method(), request.url());
            t.record_wait(&request, status, wait, retry, sent);
        }
    }
}

impl HttpTransport<'_> {
    // Records every sent credential and received challenge token in `sent` so they are scrubbed from errors and traces.
    async fn send_once(
        &self,
        allowed: &AllowedRequest,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
        credential: &mut Option<Secret>,
    ) -> Result<Reply, AppError> {
        let failed = |round: usize, err: AppError, sent: &[Secret]| {
            if let Some(t) = &self.trace {
                let request = self.traced_request(allowed.method(), allowed.url());
                t.record_error(&request, round, None, &err, sent);
            }
            err
        };
        let method = Method::from_bytes(allowed.method().as_bytes()).map_err(|_| {
            failed(
                0,
                AppError::new(ErrorCode::Unexpected, "Invalid HTTP method."),
                sent,
            )
        })?;
        // Connection-bound schemes: a client of its own, so no other request can take the
        // connection between legs, and dropped with the handshake.
        let client = if self.config.connection_bound {
            self.config.build().map_err(|e| failed(0, e, sent))?
        } else {
            self.client.clone()
        };
        let mut exchange = self
            .auth
            .begin(&self.host)
            .map_err(|e| failed(0, e, sent))?;
        let mut credentials = exchange.next(None).map_err(|e| failed(0, e, sent))?;
        let mut certificate: Option<Vec<u8>> = None;
        let mut last_round = 0;
        for round in 0..=MAX_AUTH_ROUNDS {
            last_round = round;
            let mut request = client
                .request(method.clone(), allowed.url().clone())
                .header(ACCEPT, "application/json");
            if let Some(secret) = &credentials {
                request = request.header(
                    AUTHORIZATION,
                    header_value(secret).map_err(|e| failed(round, e, sent))?,
                );
                if !sent.contains(secret) {
                    sent.push(secret.clone());
                }
                *credential = Some(secret.clone());
            }
            if let Some(body) = body {
                request = request
                    .header(CONTENT_TYPE, "application/json")
                    .body(body.to_vec());
            }
            let started = Instant::now();
            let response = match request.send().await {
                Ok(response) => response,
                Err(e) => {
                    let err = map_reqwest_error(e);
                    if let Some(t) = &self.trace {
                        let request = self.traced_request(allowed.method(), allowed.url());
                        t.record_error(&request, round, Some(started.elapsed()), &err, sent);
                    }
                    return Err(err);
                }
            };
            let status = response.status();
            let rate = RateHeaders::from_lookup(|name| {
                response
                    .headers()
                    .get(name)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string)
            });
            let headers = self.trace.as_ref().map(|_| response.headers().clone());
            let traced = |body: Option<&[u8]>, error: Option<&AppError>, sent: &[Secret]| {
                if let (Some(t), Some(headers)) = (&self.trace, &headers) {
                    let exchange = Exchange {
                        round,
                        duration: started.elapsed(),
                        status: status.as_u16(),
                        headers,
                        body,
                        error,
                    };
                    t.record(
                        &self.traced_request(allowed.method(), allowed.url()),
                        &exchange,
                        sent,
                    );
                }
            };
            let challenges = www_authenticate(&response);
            for token in challenge_tokens(&challenges) {
                let token = Secret::new(token);
                if !sent.contains(&token) {
                    sent.push(token);
                }
            }
            if let Some(der) = peer_certificate(&response) {
                match &certificate {
                    None => {
                        exchange.set_server_certificate(&der);
                        certificate = Some(der);
                    }
                    // A sanity check only: a different certificate shows the handshake did not
                    // stay with one server endpoint. The same certificate does not prove the
                    // same connection; the dedicated client is what keeps the legs on one.
                    Some(first) if *first != der => {
                        let err = AppError::new(
                            ErrorCode::Auth,
                            "The server certificate changed during sign-in.",
                        );
                        traced(None, Some(&err), sent);
                        return Err(err);
                    }
                    Some(_) => {}
                }
            }
            if status != StatusCode::UNAUTHORIZED {
                // Mutual authentication: before a 2xx body is accepted, the exchange checks the
                // server's last token. Other statuses become errors anyway (`map_status`).
                if status.is_success() {
                    if let Err(e) = exchange.finish(&challenges) {
                        traced(None, Some(&e), sent);
                        return Err(e);
                    }
                }
                let bytes = match response.bytes().await {
                    Ok(bytes) => bytes,
                    Err(e) => {
                        let err = map_reqwest_error(e);
                        traced(None, Some(&err), sent);
                        return Err(err);
                    }
                };
                traced(Some(&bytes[..]), None, sent);
                // A redirect with a challenge is Services' answer to a wrong token
                // (`request::map_reply`); it is never followed.
                return Ok(Reply::new(status.as_u16(), bytes.to_vec())
                    .with_rate(rate)
                    .with_challenge(!challenges.is_empty()));
            }
            // Read the body so the connection can be reused (connection-bound schemes).
            let body = response.bytes().await.unwrap_or_default();
            traced(Some(&body[..]), None, sent);
            if round == MAX_AUTH_ROUNDS {
                break;
            }
            // All values at once (joined as HTTP allows), so the exchange chooses its scheme
            // from everything offered, not by header order.
            let next = if challenges.is_empty() {
                None
            } else {
                exchange
                    .next(Some(&challenges.join(", ")))
                    .map_err(|e| failed(round, e, sent))?
            };
            match next {
                Some(secret) => credentials = Some(secret),
                None => break,
            }
        }
        Err(failed(
            last_round,
            AppError::new(
                ErrorCode::Auth,
                "The server did not accept the credentials.",
            ),
            sent,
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
mod tests {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;

    use super::*;
    use crate::domain::settings::Connection;
    use crate::infra::auth::pat::PatAuthenticator;
    use crate::services::ports::AuthExchange;

    fn atlas(connection: Connection) -> Target {
        Target::new(connection, "Atlas")
    }

    fn local(scheme: &str, port: u16) -> Target {
        atlas(Connection {
            server_url: format!("{scheme}://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            allow_http: scheme == "http",
            ..Connection::default()
        })
    }

    async fn canned_server(
        connections: usize,
        answer: impl Fn(&str) -> (&'static str, String) + Send + 'static,
    ) -> (u16, tokio::task::JoinHandle<Vec<String>>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let mut seen = Vec::new();
            for _ in 0..connections {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]).to_string();
                let (status, body) = answer(&request);
                let response = format!(
                    "HTTP/1.1 {status}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                // A TLS client hangs up on this answer.
                let _ = socket.write_all(response.as_bytes()).await;
                seen.push(request.lines().next().unwrap_or_default().to_string());
            }
            seen
        });
        (port, server)
    }

    #[tokio::test]
    async fn probe_is_decided_once_and_pat_header_is_sent() {
        let (port, server) = canned_server(3, |request| {
            let line = request.lines().next().unwrap();
            assert!(request.contains("authorization: Basic OmFiYw=="), "{line}");
            let (status, body) = if line.contains("api-version=7.1") {
                (
                    "400 Bad Request",
                    r#"{"typeKey":"VssVersionOutOfRangeException"}"#,
                )
            } else if line.starts_with("GET") {
                ("404 Not Found", "{}")
            } else {
                ("200 OK", "{}")
            };
            (status, body.to_string())
        })
        .await;
        let settings = local("http", port);
        let auth = PatAuthenticator::new(Some(&Secret::new("abc"))).unwrap();
        let transport = HttpTransport::new(&settings, &auth).unwrap();
        let err = transport
            .get(&Scope::Project, "wit/fields", &[])
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::NotFound);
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

    #[tokio::test]
    async fn redirect_to_sign_in_is_an_auth_error() {
        let (port, server) = canned_server(2, |request| {
            // The extra header lines ride on the status line of the canned answer.
            let status = if request.contains("/_apis/projects") {
                "302 Found\r\nlocation: https://signin.example.com/login\r\nwww-authenticate: Bearer authorization_uri=https://signin.example.com\r\nwww-authenticate: Basic realm=\"https://127.0.0.1/\""
            } else {
                "302 Found\r\nlocation: https://elsewhere.example.com/"
            };
            (status, "<html></html>".to_string())
        })
        .await;
        let settings = local("http", port);
        let auth = PatAuthenticator::new(Some(&Secret::new("abc"))).unwrap();
        let transport = HttpTransport::new(&settings, &auth).unwrap();
        let err = transport
            .get(&Scope::Collection, "projects", &[])
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth, "{}", err.message);
        assert!(
            err.message
                .starts_with("The token is missing, invalid or expired"),
            "{}",
            err.message
        );
        let err = transport
            .get(&Scope::Project, "wit/fields", &[])
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Unexpected, "{}", err.message);
        assert!(
            err.message.contains("Check the server address"),
            "{}",
            err.message
        );
        let seen = server.await.unwrap();
        assert_eq!(
            seen,
            [
                "GET /DefaultCollection/_apis/projects?api-version=7.1 HTTP/1.1",
                "GET /DefaultCollection/Atlas/_apis/wit/fields?api-version=7.1 HTTP/1.1",
            ]
        );
    }

    struct RenewingBearer {
        token: std::sync::Mutex<&'static str>,
        renewals: std::sync::Mutex<Vec<Option<String>>>,
    }

    impl Authenticator for RenewingBearer {
        fn begin(&self, _: &str) -> Result<Box<dyn AuthExchange>, AppError> {
            struct Once(Option<Secret>);
            impl AuthExchange for Once {
                fn next(&mut self, _: Option<&str>) -> Result<Option<Secret>, AppError> {
                    Ok(self.0.take())
                }
            }
            let token = *self.token.lock().unwrap();
            Ok(Box::new(Once(Some(Secret::new(format!("Bearer {token}"))))))
        }

        fn renew<'a>(
            &'a self,
            rejected: Option<&'a Secret>,
        ) -> crate::services::ports::BoxFuture<'a, Result<bool, AppError>> {
            self.renewals
                .lock()
                .unwrap()
                .push(rejected.map(|r| r.expose().to_string()));
            let renewed = rejected.is_some();
            if renewed {
                *self.token.lock().unwrap() = "synthetic0bearer0new";
            }
            Box::pin(async move { Ok(renewed) })
        }
    }

    #[tokio::test]
    async fn refused_bearer_token_is_renewed_once_and_kept_out_of_the_trace() {
        let (port, server) = canned_server(4, |request| {
            if request.contains("authorization: Bearer synthetic0bearer0new") {
                if request.contains("/_apis/projects") {
                    ("200 OK", r#"{"count":0,"value":[]}"#.to_string())
                } else {
                    (
                        "401 Unauthorized\r\nwww-authenticate: Bearer",
                        r#"{"message":"token synthetic0bearer0new refused"}"#.to_string(),
                    )
                }
            } else {
                let status = if request.contains("/_apis/projects") {
                    "302 Found\r\nlocation: https://signin.example.com/\r\nwww-authenticate: Bearer authorization_uri=https://signin.example.com"
                } else {
                    "401 Unauthorized\r\nwww-authenticate: Bearer"
                };
                (status, r#"{"echo":"Bearer synthetic0bearer0old"}"#.to_string())
            }
        })
        .await;
        let settings = local("http", port);
        let auth = RenewingBearer {
            token: std::sync::Mutex::new("synthetic0bearer0old"),
            renewals: std::sync::Mutex::new(Vec::new()),
        };
        let dir = tempfile::tempdir().unwrap();
        let tracer = Arc::new(Tracer::new(dir.path(), || true));
        let transport = HttpTransport::new(&settings, &auth)
            .unwrap()
            .with_trace(tracer.clone());
        transport
            .get(&Scope::Collection, "projects", &[])
            .await
            .unwrap();
        *auth.token.lock().unwrap() = "synthetic0bearer0old";
        let err = transport
            .get(&Scope::Project, "wit/fields", &[])
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth, "{}", err.message);
        assert!(!err.message.contains("synthetic0bearer"), "{}", err.message);
        assert_eq!(
            *auth.renewals.lock().unwrap(),
            [
                None,
                Some("Bearer synthetic0bearer0old".to_string()),
                None,
                Some("Bearer synthetic0bearer0old".to_string()),
            ]
        );
        assert_eq!(server.await.unwrap().len(), 4);
        let trace = std::fs::read_to_string(tracer.path()).unwrap();
        assert_no_credentials(&trace, &["synthetic0bearer0old", "synthetic0bearer0new"]);
        trace::assert_schema(&trace);
        for expected in [
            r#""status":302"#,
            r#""authenticate":["Bearer"]"#,
            r#""location":{"same_host":false,"scheme":"https"}"#,
        ] {
            assert!(trace.contains(expected), "missing {expected}:\n{trace}");
        }
    }

    #[tokio::test]
    async fn entra_bearer_token_never_goes_to_another_host_or_plain_http() {
        use crate::infra::auth::entra::identity::testing::{token_body, FakeIdentity};
        use crate::infra::auth::entra::EntraAuthenticator;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            tokio::time::timeout(Duration::from_millis(500), listener.accept())
                .await
                .is_ok()
        });
        let fake = FakeIdentity::new(&[(200, &token_body("synthetic0bearer0probe", None, 3600))]);
        let refresh = Secret::new("synthetic-refresh-probe");
        let auth =
            EntraAuthenticator::new("entra:test-probe".into(), Some(&refresh), fake).unwrap();
        for scheme in ["http", "https"] {
            let mut target = local(scheme, port);
            target.connection.auth = AuthKind::Entra;
            let err = HttpTransport::new(&target, &auth).err().unwrap();
            assert_eq!(err.code, ErrorCode::Blocked, "{scheme}: {}", err.message);
        }
        let err = HttpTransport::new(&local("http", port), &auth)
            .err()
            .unwrap();
        assert_eq!(err.code, ErrorCode::Blocked, "{}", err.message);
        assert!(!server.await.unwrap(), "the local server got a connection");
    }

    #[tokio::test]
    async fn entra_authenticator_is_refused_for_plain_http_whatever_the_connection_says() {
        use crate::infra::auth::entra::identity::testing::{token_body, FakeIdentity};
        use crate::infra::auth::entra::EntraAuthenticator;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        let server = tokio::spawn(async move {
            let mut bearer = false;
            while let Ok(Ok((mut socket, _))) =
                tokio::time::timeout(Duration::from_millis(500), listener.accept()).await
            {
                let mut buf = vec![0u8; 8192];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                bearer |= String::from_utf8_lossy(&buf[..n])
                    .to_ascii_lowercase()
                    .contains("bearer");
                let _ = socket
                    .write_all(
                        b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\n{}",
                    )
                    .await;
            }
            bearer
        });
        let fake = FakeIdentity::new(&[(200, &token_body("synthetic0bearer0proxy", None, 3600))]);
        let refresh = Secret::new("synthetic-refresh-proxy");
        let auth =
            EntraAuthenticator::new("entra:test-proxy".into(), Some(&refresh), fake).unwrap();
        auth.renew(None).await.unwrap();
        let target = atlas(Connection {
            server_url: "http://dev.azure.com:8080".into(),
            collection: "example-org".into(),
            allow_http: true,
            auth: AuthKind::Pat,
            ..Connection::default()
        });
        match HttpTransport::new(&target, &auth) {
            Err(err) => assert_eq!(err.code, ErrorCode::Blocked, "{}", err.message),
            Ok(transport) => {
                let sent = transport
                    .with_proxy(&proxy)
                    .get(&Scope::Collection, "projects", &[])
                    .await;
                panic!("not refused: {:?}", sent.map(|_| ()));
            }
        }
        assert!(!server.await.unwrap(), "the proxy saw a Bearer token");
    }

    #[tokio::test]
    async fn token_echoed_by_the_server_is_removed() {
        const TOKEN: &str = "synthetic0token0value";
        let header = STANDARD.encode(format!(":{TOKEN}"));
        let echoed = header.clone();
        let (port, server) = canned_server(1, move |_| {
            let body =
                format!(r#"{{"message":"PAT {TOKEN} rejected; raw {echoed}; pair :{TOKEN}"}}"#);
            ("400 Bad Request", body)
        })
        .await;
        let settings = local("http", port);
        let auth = PatAuthenticator::new(Some(&Secret::new(TOKEN))).unwrap();
        let transport = HttpTransport::new(&settings, &auth).unwrap();
        let message = transport
            .get(&Scope::Project, "wit/fields", &[])
            .await
            .unwrap_err()
            .message;
        server.await.unwrap();
        assert!(!message.contains(TOKEN), "{message}");
        assert!(!message.contains(&header), "{message}");
        assert!(message.contains("PAT <redacted> rejected"), "{message}");
    }

    #[test]
    fn ca_file_must_be_a_small_regular_file() {
        let dir = std::env::temp_dir().join(format!("adomap-ca-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let small = dir.join("ca.pem");
        std::fs::write(&small, b"-----BEGIN CERTIFICATE-----").unwrap();
        assert!(read_ca_file(&small).is_ok());
        let big = dir.join("big.pem");
        std::fs::write(&big, vec![b'a'; MAX_CA_FILE_BYTES as usize + 1]).unwrap();
        assert_eq!(read_ca_file(&big).unwrap_err().code, ErrorCode::Tls);
        assert_eq!(read_ca_file(&dir).unwrap_err().code, ErrorCode::Tls);
        #[cfg(unix)]
        assert_eq!(
            read_ca_file(std::path::Path::new("/dev/zero"))
                .unwrap_err()
                .code,
            ErrorCode::Tls
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn tls_errors_are_found_by_type() {
        use rustls::{CertificateError, Error as TlsError};
        use std::io;
        #[derive(Debug)]
        struct Outer(io::Error);
        impl std::fmt::Display for Outer {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                f.write_str("client error (Connect)")
            }
        }
        impl std::error::Error for Outer {
            fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
                Some(&self.0)
            }
        }
        let wrapped = |e: TlsError| Outer(io::Error::new(io::ErrorKind::InvalidData, e));
        let reason = |e: &Outer| find_rustls_error(e).map(tls_reason);
        assert_eq!(
            reason(&wrapped(TlsError::InvalidCertificate(
                CertificateError::UnknownIssuer
            ))),
            Some("the certificate is not issued by a trusted authority")
        );
        assert_eq!(
            reason(&wrapped(TlsError::InvalidCertificate(
                CertificateError::Expired
            ))),
            Some("the certificate has expired")
        );
        assert_eq!(
            reason(&wrapped(TlsError::InvalidCertificate(
                CertificateError::NotValidForName
            ))),
            Some("the certificate does not match the server name")
        );
        let plain = Outer(io::Error::other("tls certificate handshake"));
        assert_eq!(reason(&plain), None);
        let direct = TlsError::DecryptError;
        assert_eq!(
            find_rustls_error(&direct).map(tls_reason),
            Some("the TLS handshake failed")
        );
    }

    #[tokio::test]
    async fn non_tls_answer_maps_to_tls_error() {
        let (port, server) = canned_server(1, |_| ("400 Bad Request", String::new())).await;
        let settings = local("https", port);
        let auth = PatAuthenticator::new(Some(&Secret::new("abc"))).unwrap();
        let transport = HttpTransport::new(&settings, &auth).unwrap();
        let err = transport
            .get(&Scope::Project, "wit/fields", &[])
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Tls, "{}", err.message);
        assert!(
            err.message.contains("did not answer with TLS"),
            "{}",
            err.message
        );
        server.await.unwrap();
    }

    // Failure messages print only the index and line so tests never leak even synthetic credentials.
    fn assert_no_credentials(trace: &str, secrets: &[&str]) {
        for (i, secret) in secrets.iter().enumerate() {
            assert!(!trace.contains(secret), "secret #{i} is in the trace");
        }
        for (n, line) in trace.lines().enumerate() {
            let lower = line.to_ascii_lowercase();
            for word in ["authorization", "basic ", "bearer ", "negotiate ", "ntlm "] {
                if let Some(i) = lower.find(word) {
                    let after = &line[i + word.len()..];
                    assert!(
                        after
                            .trim_start_matches([':', ' '])
                            .starts_with("<redacted>"),
                        "unredacted {word:?} on trace line {}",
                        n + 1
                    );
                }
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn diagnose_trace_of_detect_and_refresh_is_metadata_only() {
        use adomap_mock::{MockServer, Options, SCENARIO};
        const TOKEN: &str = "synthetic-trace-pat-0001";
        let mock = MockServer::start(
            SCENARIO,
            Options {
                pat: Some(TOKEN.into()),
                throttle_first: 1,
                ..Options::default()
            },
        )
        .await;
        let scenario: serde_json::Value = serde_json::from_str(SCENARIO).unwrap();
        let connection = Connection {
            server_url: mock.base_url.clone(),
            collection: scenario["collection"].as_str().unwrap().into(),
            api_version: "7.2".into(),
            allow_http: true,
            ..Connection::default()
        };
        let target = Target::new(connection, scenario["project"].as_str().unwrap());
        let dir = tempfile::tempdir().unwrap();
        let tracer = Arc::new(Tracer::new(dir.path(), || true));
        let auth = PatAuthenticator::new(Some(&Secret::new(TOKEN))).unwrap();
        let transport = HttpTransport::new(&target, &auth)
            .unwrap()
            .with_trace(tracer.clone());
        let presets = adomap_core::presets::builtin();
        let detection = super::super::discovery::detect(&transport, &target, &presets, || 0)
            .await
            .unwrap();
        super::super::fetch::fetch_teams(
            &transport,
            &target,
            &detection.profile,
            &crate::domain::settings::ProjectOverlay::default(),
        )
        .await
        .unwrap();
        let wrong = PatAuthenticator::new(Some(&Secret::new("synthetic-wrong-pat"))).unwrap();
        let err = HttpTransport::new(&target, &wrong)
            .unwrap()
            .with_trace(tracer.clone())
            .get(&Scope::Project, "wit/fields", &[])
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);

        let trace = std::fs::read_to_string(tracer.path()).unwrap();
        trace::assert_schema(&trace);
        let basic = STANDARD.encode(format!(":{TOKEN}"));
        assert_no_credentials(&trace, &[TOKEN, &basic, "synthetic-wrong-pat"]);
        assert!(!trace.contains("127.0.0.1"), "host in the trace");
        let s = |v: &serde_json::Value| v.as_str().map(str::to_string);
        let mut words: Vec<String> = ["collection", "project", "team"]
            .iter()
            .filter_map(|k| s(&scenario[*k]))
            .collect();
        for team in scenario["teams"].as_array().unwrap() {
            words.extend(s(&team["name"]));
        }
        for other in scenario["otherProjects"].as_array().unwrap() {
            words.extend(s(&other["name"]));
            words.extend(s(&other["team"]));
        }
        for item in scenario["items"].as_array().unwrap() {
            words.extend(s(&item["title"]));
            words.extend(s(&item["assignee"]));
        }
        for (i, word) in words.iter().enumerate() {
            assert!(
                !trace.contains(word.as_str()),
                "scenario word #{i} in the trace"
            );
        }
        let exchanges = trace.matches(r#""ev":"exchange""#).count();
        assert_eq!(exchanges, mock.requests().len(), "{trace}");
        for expected in [
            r#""query":{"api-version":"7.2"}"#,
            r#""type_key":"VssInvalidPreviewVersionException""#,
            r#""ev":"wait""#,
            r#""kind":"throttled""#,
            r#""retry_after":"1""#,
            r#""path":"/{collection: len 17}/{project: len 5}/_apis/wit/workitemsbatch""#,
            r#""path":"/{collection: len 17}/{project: len 5}/{team: len 10, space}/_apis/work/teamsettings/iterations""#,
            r#""error_code":"TF400813""#,
            r#""error":{"code":"Auth","message":"The server did not accept the credentials"}"#,
        ] {
            assert!(trace.contains(expected), "missing {expected}:\n{trace}");
        }
    }

    mod negotiate {
        use std::cell::RefCell;

        use adomap_mock::negotiate::{
            Final, NegotiateStub, CLIENT_1, CLIENT_2, SERVER_1, SERVER_FINAL,
        };

        use super::*;
        use crate::infra::auth::negotiate::{AuthContext, NegotiateAuthenticator, Scheme};

        thread_local! {
            // Thread-local so single-threaded `#[tokio::test]` runs do not interfere.
            static SEEN: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
        }

        fn seen() -> Vec<String> {
            SEEN.with(|s| s.borrow().clone())
        }

        struct Fake {
            step: u8,
        }

        impl AuthContext for Fake {
            fn step(
                &mut self,
                input: Option<&[u8]>,
                binding: Option<&[u8]>,
            ) -> Result<Option<Vec<u8>>, AppError> {
                let input = input.map(|i| String::from_utf8_lossy(i).to_string());
                SEEN.with(|s| {
                    s.borrow_mut().push(format!(
                        "in={input:?} cb={}",
                        binding.map_or(0, <[u8]>::len)
                    ))
                });
                let (next, out) = match (self.step, input.as_deref()) {
                    (0, None) => (1, Some(CLIENT_1)),
                    (1, Some(SERVER_1)) => (2, Some(CLIENT_2)),
                    (2, Some(SERVER_FINAL)) => (3, None),
                    _ => return Err(AppError::new(ErrorCode::Auth, "fake: bad token")),
                };
                self.step = next;
                Ok(out.map(|t| t.as_bytes().to_vec()))
            }

            fn is_complete(&self) -> bool {
                self.step == 3
            }

            fn mutual_auth(&self) -> bool {
                self.is_complete()
            }
        }

        fn fake_start(
            scheme: Scheme,
            host: &str,
            _spn: Option<&str>,
        ) -> Result<Option<Box<dyn AuthContext>>, AppError> {
            assert_eq!(host, "127.0.0.1");
            SEEN.with(|s| s.borrow_mut().push(format!("start {scheme:?}")));
            Ok(Some(Box::new(Fake { step: 0 })))
        }

        fn header(token: &str) -> String {
            format!("Negotiate {}", NegotiateStub::encode(token))
        }

        async fn tls_stub(last: Final, dir: &tempfile::TempDir) -> (NegotiateStub, Target) {
            let stub = NegotiateStub::start(true, last).await;
            let ca = dir.path().join("ca.pem");
            std::fs::write(&ca, stub.ca_pem.as_ref().unwrap()).unwrap();
            let settings = atlas(Connection {
                server_url: stub.base_url.clone(),
                collection: "DefaultCollection".into(),
                ca_cert_path: ca.display().to_string(),
                auth: AuthKind::Windows,
                ..Connection::default()
            });
            (stub, settings)
        }

        #[tokio::test]
        async fn legs_share_one_http1_connection() {
            let dir = tempfile::tempdir().unwrap();
            let (stub, settings) = tls_stub(Final::Token(SERVER_FINAL.into()), &dir).await;
            let auth = NegotiateAuthenticator::with_start(fake_start, None);
            let transport = HttpTransport::new(&settings, &auth).unwrap();
            let body = serde_json::json!({"query": "SELECT [System.Id] FROM WorkItems"});
            transport.post(PostEndpoint::Wiql, &body).await.unwrap();

            let legs = stub.legs();
            assert_eq!(legs.len(), 3, "{legs:#?}");
            let auths: Vec<Option<String>> = legs.iter().map(|l| l.authorization.clone()).collect();
            assert_eq!(
                auths,
                [None, Some(header(CLIENT_1)), Some(header(CLIENT_2))]
            );
            for leg in &legs {
                assert_eq!(leg.peer, legs[0].peer, "another TCP connection");
                assert_eq!(leg.version, "HTTP/1.1");
                assert_eq!(leg.method, "POST");
                assert_eq!(
                    leg.path_and_query,
                    "/DefaultCollection/Atlas/_apis/wit/wiql?api-version=7.1"
                );
                assert_eq!(leg.body, serde_json::to_vec(&body).unwrap());
            }
            let cb = "tls-server-end-point:".len() + 32;
            assert_eq!(
                seen(),
                [
                    "start Negotiate".to_string(),
                    format!("in=None cb={cb}"),
                    format!("in=Some({SERVER_1:?}) cb={cb}"),
                    format!("in=Some({SERVER_FINAL:?}) cb={cb}"),
                ]
            );

            transport
                .get(&Scope::Project, "wit/fields", &[])
                .await
                .unwrap();
            let legs = stub.legs();
            assert_eq!(legs.len(), 6);
            assert!(legs[3..].iter().all(|l| l.peer == legs[3].peer));
        }

        #[tokio::test]
        async fn response_without_mutual_auth_is_rejected() {
            for last in [Final::NoToken, Final::Token("forged".into())] {
                let dir = tempfile::tempdir().unwrap();
                let (stub, settings) = tls_stub(last, &dir).await;
                let auth = NegotiateAuthenticator::with_start(fake_start, None);
                let transport = HttpTransport::new(&settings, &auth).unwrap();
                let err = transport
                    .get(&Scope::Project, "wit/fields", &[])
                    .await
                    .unwrap_err();
                assert_eq!(err.code, ErrorCode::Auth, "{}", err.message);
                assert_eq!(stub.legs().len(), 3);
            }
        }

        #[tokio::test]
        async fn tokens_and_challenges_echoed_by_the_server_are_removed() {
            let dir = tempfile::tempdir().unwrap();
            let (_stub, settings) = tls_stub(Final::EchoError, &dir).await;
            let auth = NegotiateAuthenticator::with_start(fake_start, None);
            let tracer = Arc::new(Tracer::new(dir.path(), || true));
            let transport = HttpTransport::new(&settings, &auth)
                .unwrap()
                .with_trace(tracer.clone());
            let message = transport
                .get(&Scope::Project, "wit/fields", &[])
                .await
                .unwrap_err()
                .message;
            assert!(message.contains("Rejected"), "{message}");
            let trace = std::fs::read_to_string(tracer.path()).unwrap();
            trace::assert_schema(&trace);
            assert!(
                trace.contains(r#""authenticate":["Negotiate","NTLM"]"#),
                "{trace}"
            );
            let encoded: Vec<String> = [CLIENT_1, CLIENT_2, SERVER_1]
                .iter()
                .map(|s| NegotiateStub::encode(s))
                .collect();
            for secret in &encoded {
                assert!(!message.contains(secret), "{message}");
            }
            let secrets: Vec<&str> = encoded.iter().map(String::as_str).collect();
            super::assert_no_credentials(&trace, &secrets);
        }

        #[tokio::test]
        async fn plain_http_is_refused_without_a_request() {
            let stub = NegotiateStub::start(false, Final::Token(SERVER_FINAL.into())).await;
            let settings = atlas(Connection {
                server_url: stub.base_url.clone(),
                collection: "DefaultCollection".into(),
                allow_http: true,
                auth: AuthKind::Windows,
                ..Connection::default()
            });
            let auth = NegotiateAuthenticator::with_start(fake_start, None);
            let err = HttpTransport::new(&settings, &auth).err().unwrap();
            assert_eq!(err.code, ErrorCode::InvalidInput);
            assert_eq!(
                err.message,
                "Sign-in without a token needs HTTPS. Use an https:// server address, or a personal access token."
            );
            assert!(stub.legs().is_empty());
            assert!(seen().is_empty());
            let pat = PatAuthenticator::new(Some(&Secret::new("abc"))).unwrap();
            let settings = Target {
                connection: Connection {
                    auth: AuthKind::Pat,
                    ..settings.connection
                },
                ..settings
            };
            assert!(HttpTransport::new(&settings, &pat).is_ok());
        }
    }
}
