//! Real `Transport` (security-sensitive).
//!
//! - reqwest with rustls and the OS trust store (rustls-platform-verifier), plus the PEM
//!   bundle at `settings.ca_cert_path` if set. No option to ignore certificate errors.
//! - Auth: `Authenticator::begin(host)`, pre-emptive header, then answer 401 challenges
//!   (bounded rounds).
//! - `api-version`: `settings.api_version`, probing downward (7.1, 7.0, 6.0, 5.0) when the
//!   server rejects it. Decided once per transport.
//! - Read-only allowlist: only an `AllowedRequest` (from `adomap_core::azure_devops::request`)
//!   is sent; building one runs `check_allowed`. Redirects are not followed.
//! - Never log a token, an `Authorization` header or a URL with credentials.
use std::sync::Mutex;
use std::time::Duration;

use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, WWW_AUTHENTICATE};
use reqwest::{Method, StatusCode, Url};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::Settings;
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
        let host = roots
            .collection()
            .host_str()
            .unwrap_or_default()
            .to_string();
        let mut builder = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .https_only(!settings.allow_http)
            .user_agent(concat!("adomap/", env!("CARGO_PKG_VERSION")));
        let ca_path = settings.ca_cert_path.trim();
        if !ca_path.is_empty() {
            let pem = read_ca_file(std::path::Path::new(ca_path))?;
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

    /// One request with the auth handshake. Returns the first non-401 response. Each
    /// credential sent is added to `sent`.
    async fn send_authenticated(
        &self,
        method: Method,
        url: Url,
        body: Option<Vec<u8>>,
        sent: &mut Vec<Secret>,
    ) -> Result<(StatusCode, Vec<u8>), AppError> {
        // From here on, only what the allowlist admitted is sent.
        let allowed = AllowedRequest::new(method.as_str(), url, &self.roots)?;
        let method = Method::from_bytes(allowed.method().as_bytes())
            .map_err(|_| AppError::new(ErrorCode::Unexpected, "Invalid HTTP method."))?;
        let mut exchange = self.auth.begin(&self.host)?;
        let mut credentials = exchange.next(None)?;
        for round in 0..=MAX_AUTH_ROUNDS {
            let mut request = self
                .client
                .request(method.clone(), allowed.url().clone())
                .header(ACCEPT, "application/json");
            if let Some(secret) = &credentials {
                request = request.header(AUTHORIZATION, header_value(secret)?);
                if !sent.contains(secret) {
                    sent.push(secret.clone());
                }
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
    use crate::infra::auth::pat::PatAuthenticator;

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
        let settings = Settings {
            server_url: format!("http://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            project: "Atlas".into(),
            allow_http: true,
            ..Settings::default()
        };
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
        let settings = Settings {
            server_url: format!("http://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            project: "Atlas".into(),
            allow_http: true,
            ..Settings::default()
        };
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
        let settings = Settings {
            server_url: format!("https://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            project: "Atlas".into(),
            ..Settings::default()
        };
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
}
