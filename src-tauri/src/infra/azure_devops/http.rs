//! Real `Transport` (security-sensitive).
//!
//! - reqwest with rustls and the OS trust store (rustls-platform-verifier), plus the PEM
//!   bundle at `connection.ca_cert_path` if set. No option to ignore certificate errors.
//! - Auth: `Authenticator::begin(host)`, pre-emptive header, then answer 401 challenges
//!   (bounded rounds). A final 2xx response's `WWW-Authenticate` goes to `AuthExchange::finish`
//!   (Negotiate mutual authentication) before the response is accepted.
//! - Windows sign-in (`AuthKind::Windows`, connection-bound schemes): HTTP/1.1 only (IIS refuses
//!   Negotiate/NTLM over HTTP/2), and every leg of a handshake on one connection: a dedicated
//!   client per handshake that keeps at most one idle connection, each 401 body drained. The
//!   server's leaf certificate (`TlsInfo`) goes to the exchange for the TLS channel binding.
//! - `api-version`: `connection.api_version`, probing downward (7.1, 7.0, 6.0, 5.0) when the
//!   server rejects it. Decided once per transport.
//! - Read-only allowlist: only an `AllowedRequest` (from `adomap_core::azure_devops::request`)
//!   is sent; building one runs `check_allowed`. Redirects are not followed.
//! - Never log a token, an `Authorization` header or a URL with credentials.
//! - Diagnose mode: when `trace::active()` gives a tracer, every response (each auth round,
//!   each `api-version` probe) and every failed send is written to it, redacted there.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, WWW_AUTHENTICATE};
use reqwest::{Method, StatusCode, Url};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::secret::Secret;
use crate::domain::settings::{AuthKind, Target};
use crate::infra::trace::{self, DataFields, Exchange, Tracer};
use crate::services::ports::Authenticator;

use super::request::{
    api_url, is_version_error, map_status, next_version, proves_version, redact, scrub_sent,
    with_api_version, AllowedRequest, Roots,
};
use super::transport::{PostEndpoint, Scope, Transport};

/// Challenge/response rounds after the first request (NTLM needs two).
const MAX_AUTH_ROUNDS: usize = 3;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Upper bound for the CA bundle file. A large corporate bundle is a few hundred KiB.
const MAX_CA_FILE_BYTES: u64 = 1024 * 1024;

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

/// The `rustls::Error` in the cause chain of `err`, if any. TLS errors reach reqwest wrapped
/// in an `io::Error`, whose `source()` skips the wrapped error, so that one is opened too.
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

/// Short reason for a TLS failure. Built from the error type only, never from its text.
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
    let detail = error_detail(&err);
    let with_detail = |msg: &str| {
        if detail.is_empty() {
            msg.to_string()
        } else {
            format!("{msg} ({detail})")
        }
    };
    if err.is_timeout() {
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

/// Reads the CA bundle. Only a regular file up to `MAX_CA_FILE_BYTES`: a device or a FIFO
/// (`/dev/zero`, a pipe) would hang the app or fill its memory.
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

/// What every client of a transport is built from.
struct ClientConfig {
    allow_http: bool,
    /// Extra trusted roots from `connection.ca_cert_path`.
    ca_certs: Vec<reqwest::Certificate>,
    /// Windows sign-in: HTTP/1.1, one connection, TLS info on responses.
    connection_bound: bool,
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
            // Merged with the OS trust store (platform verifier with extra roots).
            builder = builder.tls_certs_merge(self.ca_certs.iter().cloned());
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
                    error_detail(&e.without_url())
                ),
            )
        })
    }
}

/// The leaf certificate DER the response came over, when TLS info is on.
fn peer_certificate(response: &reqwest::Response) -> Option<Vec<u8>> {
    response
        .extensions()
        .get::<reqwest::tls::TlsInfo>()
        .and_then(|info| info.peer_certificate())
        .map(<[u8]>::to_vec)
}

/// The credential part of each challenge in `values` (`<scheme> <token>`, several per value
/// separated by commas, blank or tab after the scheme), each alone, so `scrub_sent` removes
/// it wherever a server echoes it. Parsed here, not with the auth adapter's parser: adapters
/// do not import each other.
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
    /// Shared client (PAT). Windows sign-in builds one per handshake from `config`.
    client: reqwest::Client,
    config: ClientConfig,
    roots: Roots,
    host: String,
    configured_version: String,
    /// `api-version` the server accepted, once known.
    decided_version: Mutex<Option<String>>,
    auth: &'a dyn Authenticator,
    /// Diagnose mode, if on when the transport was built.
    trace: Option<Arc<Tracer>>,
    /// Profile fields the trace replaces with placeholders (titles, people).
    trace_fields: DataFields,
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
                "Windows sign-in needs HTTPS. Use an https:// server address, or a personal access token.",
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
            // Windows sign-in: HTTPS only, also in the client.
            allow_http: connection.allow_http && !windows,
            ca_certs,
            connection_bound: windows,
        };
        let client = config.build()?;
        Ok(HttpTransport {
            client,
            config,
            roots,
            host,
            configured_version: connection.api_version.trim().to_string(),
            decided_version: Mutex::new(None),
            auth,
            trace: trace::active(),
            trace_fields: DataFields::default(),
        })
    }

    /// Diagnose mode: the trace replaces the values of `profile`'s title and person fields
    /// with placeholders.
    pub fn with_profile(mut self, profile: &Profile) -> Self {
        self.trace_fields = DataFields::from_profile(profile);
        self
    }

    #[cfg(test)]
    fn with_trace(mut self, tracer: Arc<Tracer>) -> Self {
        self.trace = Some(tracer);
        self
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

    /// Sends with the `api-version` probe. `url` has no `api-version` yet. Every credential
    /// sent is removed from the error, should the server echo it back.
    async fn execute(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
    ) -> Result<Vec<u8>, AppError> {
        let mut sent = Vec::new();
        self.execute_probing(method, url, body, &mut sent)
            .await
            .map_err(|e| scrub_sent(e, &sent))
    }

    async fn execute_probing(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
        sent: &mut Vec<Secret>,
    ) -> Result<Vec<u8>, AppError> {
        let decided = self.decided();
        let probing = decided.is_none();
        let mut version = decided.unwrap_or_else(|| self.configured_version.clone());
        loop {
            let full = with_api_version(&url, &version);
            let (status, bytes) = self
                .send_authenticated(method.clone(), full, body.clone(), sent)
                .await?;
            if is_version_error(status.as_u16(), &bytes) {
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
            if probing && proves_version(status.as_u16()) {
                self.decide(&version);
            }
            return map_status(status.as_u16(), bytes);
        }
    }

    /// One request with the auth handshake. Returns the first non-401 response, once the
    /// exchange accepted it (`finish`). Each credential sent and each challenge received is
    /// added to `sent`, so none of them can reach an error message.
    async fn send_authenticated(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
        sent: &mut Vec<Secret>,
    ) -> Result<(StatusCode, Vec<u8>), AppError> {
        // From here on, only what the allowlist admitted is sent, on every leg. A refused
        // request is traced as it was asked for (nothing was sent).
        let allowed = match AllowedRequest::new(method.as_str(), url.clone(), &self.roots) {
            Ok(allowed) => allowed,
            Err(err) => {
                if let Some(t) = &self.trace {
                    t.record_error(method.as_str(), &url, 0, &err, sent);
                }
                return Err(err);
            }
        };
        // A failure before any response: written to the trace as an error line.
        let failed = |round: usize, err: AppError, sent: &[Secret]| {
            if let Some(t) = &self.trace {
                t.record_error(allowed.method(), allowed.url(), round, &err, sent);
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
        // Leaf certificate of the handshake's connection, from the first response with one.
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
            }
            if let Some(body) = &body {
                request = request
                    .header(CONTENT_TYPE, "application/json")
                    .body(body.clone());
            }
            let response = request
                .send()
                .await
                .map_err(|e| failed(round, map_reqwest_error(e), sent))?;
            let status = response.status();
            let headers = self.trace.as_ref().map(|_| response.headers().clone());
            // Writes this round's response to the trace, if diagnose mode is on, with the
            // error that rejects it, if any.
            let traced = |body: Option<&[u8]>, error: Option<&AppError>, sent: &[Secret]| {
                if let (Some(t), Some(headers)) = (&self.trace, &headers) {
                    let exchange = Exchange {
                        method: allowed.method(),
                        url: allowed.url(),
                        round,
                        status: status.as_u16(),
                        headers,
                        body,
                        error,
                        fields: &self.trace_fields,
                    };
                    t.record(&exchange, sent);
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
                return Ok((status, bytes.to_vec()));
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
        // The last 401 is in the trace already; the error that ends the request too.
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
        let root = self.roots.scope(scope)?;
        let url = api_url(&root, resource, query)?;
        self.execute(Method::GET, url, None).await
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
        self.execute(Method::POST, url, Some(body)).await
    }
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;

    use super::*;
    use crate::domain::settings::Connection;
    use crate::infra::auth::pat::PatAuthenticator;

    /// The project `Atlas` on `connection`.
    fn atlas(connection: Connection) -> Target {
        Target {
            connection,
            project: "Atlas".into(),
            team: String::new(),
        }
    }

    /// Plain-HTTP local server with canned answers: probe once, remember the version after a
    /// 404 (not only after a 2xx), send the PAT header.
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
                } else if line.starts_with("GET") {
                    ("404 Not Found", "{}")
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
        let settings = atlas(Connection {
            server_url: format!("http://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            allow_http: true,
            ..Connection::default()
        });
        let auth = PatAuthenticator::new(&Secret::new("abc")).unwrap();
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

    /// A server that echoes the token back bare (and in its `Basic` forms) in an error
    /// message: none of them reaches the error.
    #[tokio::test]
    async fn token_echoed_by_the_server_is_removed() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        const TOKEN: &str = "synthetic0token0value";
        let header = STANDARD.encode(format!(":{TOKEN}"));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let echoed = header.clone();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 8192];
            let _ = socket.read(&mut buf).await.unwrap();
            let body =
                format!(r#"{{"message":"PAT {TOKEN} rejected; raw {echoed}; pair :{TOKEN}"}}"#);
            let response = format!(
                "HTTP/1.1 400 Bad Request\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
            socket.write_all(response.as_bytes()).await.unwrap();
        });
        let settings = atlas(Connection {
            server_url: format!("http://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            allow_http: true,
            ..Connection::default()
        });
        let auth = PatAuthenticator::new(&Secret::new(TOKEN)).unwrap();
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
        // A directory (and, on Unix, a device such as /dev/zero) is not a regular file.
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
        // Text that mentions TLS is not a TLS error.
        let plain = Outer(io::Error::other("tls certificate handshake"));
        assert_eq!(reason(&plain), None);
        let direct = TlsError::DecryptError;
        assert_eq!(
            find_rustls_error(&direct).map(tls_reason),
            Some("the TLS handshake failed")
        );
    }

    /// A plain-HTTP answer on an `https` address surfaces as a typed TLS error from reqwest.
    #[tokio::test]
    async fn non_tls_answer_maps_to_tls_error() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut buf = vec![0u8; 4096];
            let _ = socket.read(&mut buf).await;
            let _ = socket
                .write_all(b"HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n")
                .await;
        });
        let settings = atlas(Connection {
            server_url: format!("https://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            ..Connection::default()
        });
        let auth = PatAuthenticator::new(&Secret::new("abc")).unwrap();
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

    /// Words that must never appear in a trace, besides the secrets of each test.
    /// Failure messages name the secret's index and the line number only: a test must not
    /// print a credential, even a synthetic one.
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

    /// Diagnose mode against the mock: detection (discovery responses, `api-version` probe),
    /// a refresh, and a wrong token. Every exchange is traced, and no credential is.
    #[tokio::test(flavor = "multi_thread")]
    async fn diagnose_trace_of_detect_and_refresh_holds_no_credential() {
        use adomap_mock::{MockServer, Options, SCENARIO};
        const TOKEN: &str = "synthetic-trace-pat-0001";
        let mock = MockServer::start(
            SCENARIO,
            Options {
                pat: Some(TOKEN.into()),
                ..Options::default()
            },
        )
        .await;
        let scenario: serde_json::Value = serde_json::from_str(SCENARIO).unwrap();
        let target = Target {
            connection: Connection {
                server_url: mock.base_url.clone(),
                collection: scenario["collection"].as_str().unwrap().into(),
                api_version: "7.2".into(),
                allow_http: true,
                ..Connection::default()
            },
            project: scenario["project"].as_str().unwrap().into(),
            team: String::new(),
        };
        let dir = tempfile::tempdir().unwrap();
        let tracer = Arc::new(Tracer::new(dir.path(), || true));
        let auth = PatAuthenticator::new(&Secret::new(TOKEN)).unwrap();
        let transport = HttpTransport::new(&target, &auth)
            .unwrap()
            .with_trace(tracer.clone());
        let presets =
            crate::services::ports::PresetCatalog::presets(&crate::infra::presets::BuiltinPresets);
        let detection = super::super::discovery::detect(&transport, &target, &presets, || 0)
            .await
            .unwrap();
        // As `AzureDevOpsSource::fetch_all` builds it: with the profile, for the placeholders.
        let refresh = HttpTransport::new(&target, &auth)
            .unwrap()
            .with_trace(tracer.clone())
            .with_profile(&detection.profile);
        super::super::fetch::fetch_all(
            &refresh,
            &target,
            &detection.profile,
            &crate::domain::settings::ProjectOverlay::default(),
        )
        .await
        .unwrap();
        let wrong = PatAuthenticator::new(&Secret::new("synthetic-wrong-pat")).unwrap();
        let err = HttpTransport::new(&target, &wrong)
            .unwrap()
            .with_trace(tracer.clone())
            .get(&Scope::Project, "wit/fields", &[])
            .await
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);

        let trace = std::fs::read_to_string(tracer.path()).unwrap();
        let basic = STANDARD.encode(format!(":{TOKEN}"));
        assert_no_credentials(&trace, &[TOKEN, &basic, "synthetic-wrong-pat"]);
        assert!(!trace.contains("127.0.0.1"), "host in the trace");
        // No title nor person of the scenario; placeholders instead.
        for item in scenario["items"].as_array().unwrap() {
            let title = format!("\"{}\"", item["title"].as_str().unwrap());
            assert!(!trace.contains(&title), "title {title} in the trace");
            if let Some(person) = item["assignee"].as_str() {
                assert!(!trace.contains(person), "{person} in the trace");
            }
        }
        assert!(trace.contains("<title-1>") && trace.contains("<person-1>"));
        // One response block per request; the wrong token's request ends with an error line.
        let exchanges = trace.matches("\nstatus: ").count();
        assert_eq!(exchanges, mock.requests().len(), "{trace}");
        for expected in [
            "(auth round 0)\nerror: Auth The server did not accept the credentials.\n",
            "api-version=7.2 (auth round 0)\nstatus: 400",
            "api-version=7.1 (auth round 0)\nstatus: 200",
            "/_apis/work/backlogconfiguration?api-version=7.1",
            "POST ",
            "/_apis/wit/workitemsbatch?api-version=7.1",
            "status: 401",
        ] {
            assert!(trace.contains(expected), "missing {expected:?}:\n{trace}");
        }
    }

    /// Windows sign-in through the real Negotiate exchange (scheme choice, binding, mutual
    /// auth), over a fake security context, against the mock's Negotiate stub.
    mod negotiate {
        use std::cell::RefCell;

        use adomap_mock::negotiate::{
            Final, NegotiateStub, CLIENT_1, CLIENT_2, SERVER_1, SERVER_FINAL,
        };

        use super::*;
        use crate::infra::auth::negotiate::{AuthContext, NegotiateAuthenticator, Scheme};

        thread_local! {
            /// What the fake contexts saw. `#[tokio::test]` runs on one thread per test, and
            /// the exchange is driven from it, so tests do not see each other's steps.
            static SEEN: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
        }

        fn seen() -> Vec<String> {
            SEEN.with(|s| s.borrow().clone())
        }

        /// Client side of the stub's fake mechanism: `CLIENT_1`, then `CLIENT_2` for
        /// `SERVER_1`, established by `SERVER_FINAL`.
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
        ) -> Result<Option<Box<dyn AuthContext>>, AppError> {
            assert_eq!(host, "127.0.0.1");
            SEEN.with(|s| s.borrow_mut().push(format!("start {scheme:?}")));
            Ok(Some(Box::new(Fake { step: 0 })))
        }

        fn header(token: &str) -> String {
            format!("Negotiate {}", NegotiateStub::encode(token))
        }

        /// A TLS stub and Windows sign-in settings that trust its CA (kept in `dir`).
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

        /// Three legs (401 offering NTLM first, challenge, 200 with the mutual-auth token)
        /// over TLS while the server offers HTTP/2: Negotiate is chosen, all legs on one TCP
        /// connection, HTTP/1.1, the same allowed POST and body, the binding on every step.
        #[tokio::test]
        async fn legs_share_one_http1_connection() {
            let dir = tempfile::tempdir().unwrap();
            let (stub, settings) = tls_stub(Final::Token(SERVER_FINAL.into()), &dir).await;
            let auth = NegotiateAuthenticator::with_start(fake_start);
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
            // The mock's ECDSA P-256 certificate: SHA-256 binding on every step.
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

            // The next request runs its own handshake, again on a single connection.
            transport
                .get(&Scope::Project, "wit/fields", &[])
                .await
                .unwrap();
            let legs = stub.legs();
            assert_eq!(legs.len(), 6);
            assert!(legs[3..].iter().all(|l| l.peer == legs[3].peer));
        }

        /// A final 200 without the server's token, or with a wrong one, is not accepted.
        #[tokio::test]
        async fn response_without_mutual_auth_is_rejected() {
            for last in [Final::NoToken, Final::Token("forged".into())] {
                let dir = tempfile::tempdir().unwrap();
                let (stub, settings) = tls_stub(last, &dir).await;
                let auth = NegotiateAuthenticator::with_start(fake_start);
                let transport = HttpTransport::new(&settings, &auth).unwrap();
                let err = transport
                    .get(&Scope::Project, "wit/fields", &[])
                    .await
                    .unwrap_err();
                assert_eq!(err.code, ErrorCode::Auth, "{}", err.message);
                assert_eq!(stub.legs().len(), 3);
            }
        }

        /// A server that echoes the client's Negotiate header, its token and its own
        /// challenge (sent as `Negotiate<TAB><token>, NTLM`) in an error message: none of
        /// them reaches the error.
        #[tokio::test]
        async fn tokens_and_challenges_echoed_by_the_server_are_removed() {
            let dir = tempfile::tempdir().unwrap();
            let (_stub, settings) = tls_stub(Final::EchoError, &dir).await;
            let auth = NegotiateAuthenticator::with_start(fake_start);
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
            // Diagnose mode: the challenges and the echo reach the trace without any token.
            let trace = std::fs::read_to_string(tracer.path()).unwrap();
            assert!(
                trace.contains("www-authenticate: Negotiate <redacted>"),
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

        /// Windows sign-in to an `http://` address is refused before any request, and no
        /// security context is started. PAT over HTTP is not affected.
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
            let auth = NegotiateAuthenticator::with_start(fake_start);
            let err = HttpTransport::new(&settings, &auth).err().unwrap();
            assert_eq!(err.code, ErrorCode::InvalidInput);
            assert_eq!(
                err.message,
                "Windows sign-in needs HTTPS. Use an https:// server address, or a personal access token."
            );
            assert!(stub.legs().is_empty());
            assert!(seen().is_empty());
            let pat = PatAuthenticator::new(&Secret::new("abc")).unwrap();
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
