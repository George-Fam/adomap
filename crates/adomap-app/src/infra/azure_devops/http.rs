//! Real `Transport` (security-sensitive).
//!
//! - reqwest with rustls and the OS trust store (rustls-platform-verifier), plus the PEM
//!   bundle at `connection.ca_cert_path` if set. No option to ignore certificate errors.
//! - Auth: `Authenticator::begin(host)`, pre-emptive header, then answer 401 challenges
//!   (bounded rounds). A final 2xx response's `WWW-Authenticate` goes to `AuthExchange::finish`
//!   (Negotiate mutual authentication) before the response is accepted. Bearer tokens
//!   (Entra ID): `Authenticator::renew` before each request, and once after a refusal (final
//!   401, or a 3xx with a challenge), then the request is sent once more. An Entra ID
//!   connection, or any connection given an authenticator that is `services_https_only`, is
//!   refused unless it is Azure DevOps Services over HTTPS (`is_services_host`), and its
//!   client is HTTPS only.
//! - Windows sign-in (`AuthKind::Windows`, connection-bound schemes): HTTP/1.1 only (IIS refuses
//!   Negotiate/NTLM over HTTP/2), and every leg of a handshake on one connection: a dedicated
//!   client per handshake that keeps at most one idle connection, each 401 body drained. The
//!   server's leaf certificate (`TlsInfo`) goes to the exchange for the TLS channel binding.
//! - `api-version`: `connection.api_version` (the default when empty), probing downward (7.1,
//!   7.0, 6.0, 5.0) when the server rejects it. Decided once per transport: `request::execute` (core), shared with the
//!   web extension. Only the send loop (`SendAuthenticated`) is this module's.
//! - Read-only allowlist: only an `AllowedRequest` (from `adomap_core::azure_devops::request`)
//!   is sent; `request::execute` builds it, which runs `check_allowed`, and traces a refusal
//!   through `SendAuthenticated::refused`. Redirects are not followed.
//! - Throttling: `request::execute` (core) waits and retries after a `429` (or a `503` with
//!   `Retry-After`); this module reads the headers (`RateHeaders`) and sleeps (`ThreadSleep`).
//! - Never log a token, an `Authorization` header or a URL with credentials.
//! - Diagnose mode: when `trace::active()` gives a tracer, every response (each auth round,
//!   each `api-version` probe), every failed send and every throttling wait is written to it,
//!   redacted there.
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll, Waker};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use reqwest::header::{HeaderValue, ACCEPT, AUTHORIZATION, CONTENT_TYPE, WWW_AUTHENTICATE};
use reqwest::{Method, StatusCode, Url};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::secret::Secret;
use crate::domain::settings::{is_services_host, AuthKind, Target};
use crate::infra::trace::{self, DataFields, Exchange, Tracer};
use crate::services::ports::Authenticator;

use super::request::{
    self, network_error, short_detail, with_detail, AllowedRequest, ApiVersion, NetworkFailure,
    Roots, SendAuthenticated,
};
use super::transport::{PostEndpoint, Scope, Transport};
use adomap_core::azure_devops::throttle::{RateHeaders, Reply};

/// Challenge/response rounds after the first request (NTLM needs two).
const MAX_AUTH_ROUNDS: usize = 3;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(60);
/// Upper bound for the CA bundle file. A large corporate bundle is a few hundred KiB.
const MAX_CA_FILE_BYTES: u64 = 1024 * 1024;

/// The innermost error cause, as raw text (`request::network_error` redacts it).
fn innermost_cause(err: &(dyn std::error::Error + 'static)) -> String {
    let mut last = None;
    let mut current = err.source();
    while let Some(e) = current {
        last = Some(e.to_string());
        current = e.source();
    }
    last.unwrap_or_default()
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

/// Done flag and waker of a `ThreadSleep`.
type SleepState = std::sync::Mutex<(bool, Option<Waker>)>;

/// A wait that works on whichever runtime polls it (this crate does not name one): a thread
/// sleeps, then wakes the task. Used only for throttling waits, which are rare and short.
struct ThreadSleep {
    duration: Duration,
    /// Done flag and the waker to call, shared with the thread once it is started.
    state: Option<Arc<SleepState>>,
}

impl ThreadSleep {
    fn new(duration: Duration) -> Self {
        ThreadSleep {
            duration,
            state: None,
        }
    }
}

impl Future for ThreadSleep {
    type Output = ();

    fn poll(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<()> {
        if self.duration.is_zero() {
            return Poll::Ready(());
        }
        let duration = self.duration;
        let state = self.state.get_or_insert_with(|| {
            let state = Arc::new(SleepState::new((false, None)));
            let shared = state.clone();
            std::thread::spawn(move || {
                std::thread::sleep(duration);
                let mut guard = shared.lock().unwrap_or_else(|p| p.into_inner());
                guard.0 = true;
                if let Some(waker) = guard.1.take() {
                    waker.wake();
                }
            });
            state
        });
        let mut guard = state.lock().unwrap_or_else(|p| p.into_inner());
        if guard.0 {
            Poll::Ready(())
        } else {
            guard.1 = Some(cx.waker().clone());
            Poll::Pending
        }
    }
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
    /// Tests: every request through this HTTP proxy.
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
            // Merged with the OS trust store (platform verifier with extra roots).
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
    version: ApiVersion,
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
        // Entra ID: the Bearer token goes to Azure DevOps Services over HTTPS only, whatever a
        // settings file says (checked again by the authenticator at each handshake). Also when
        // the authenticator is an Entra one and the connection says otherwise (settings
        // changed while it was in use): the authenticator decides, not the connection.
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
        Ok(HttpTransport {
            client,
            config,
            roots,
            host,
            version: ApiVersion::new(connection),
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

    /// Sends every request through the HTTP proxy at `proxy`.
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

    /// A refused request is traced as it was asked for (nothing was sent).
    fn refused(&self, method: &str, url: &Url, err: &AppError, sent: &[Secret]) {
        if let Some(t) = &self.trace {
            t.record_error(method, url, 0, err, sent);
        }
    }

    /// One request with the auth handshake (`send_once`). Bearer tokens (Entra ID): renewed
    /// first when missing or expiring, and once more, then the request sent again, when the
    /// server refused the token (a final 401, or Services' 3xx with a challenge).
    async fn send_authenticated(
        &self,
        allowed: &AllowedRequest,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
    ) -> Result<Reply, AppError> {
        let failed = |err: AppError, sent: &[Secret]| {
            if let Some(t) = &self.trace {
                t.record_error(allowed.method(), allowed.url(), 0, &err, sent);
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
        ThreadSleep::new(duration).await;
    }

    fn now_unix_ms(&self) -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_or(0, |d| u64::try_from(d.as_millis()).unwrap_or(u64::MAX))
    }

    /// Diagnose mode: the wait is written to the trace (the response is there already).
    fn waiting(
        &self,
        request: &AllowedRequest,
        status: u16,
        wait: Duration,
        retry: Option<usize>,
        sent: &[Secret],
    ) {
        if let Some(t) = &self.trace {
            t.record_wait(request.method(), request.url(), status, wait, retry, sent);
        }
    }
}

impl HttpTransport<'_> {
    /// One request with the auth handshake. Returns the first non-401 response, once the
    /// exchange accepted it (`finish`). Each credential sent and each challenge received is
    /// added to `sent`, so none of them can reach an error message. `credential`: the last
    /// `Authorization` value sent.
    async fn send_once(
        &self,
        allowed: &AllowedRequest,
        body: Option<&[u8]>,
        sent: &mut Vec<Secret>,
        credential: &mut Option<Secret>,
    ) -> Result<Reply, AppError> {
        // Only what the allowlist admitted is sent, on every leg.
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
                *credential = Some(secret.clone());
            }
            if let Some(body) = body {
                request = request
                    .header(CONTENT_TYPE, "application/json")
                    .body(body.to_vec());
            }
            let response = request
                .send()
                .await
                .map_err(|e| failed(round, map_reqwest_error(e), sent))?;
            let status = response.status();
            let rate = RateHeaders::from_lookup(|name| {
                response
                    .headers()
                    .get(name)
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string)
            });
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
        request::get(self, scope, resource, query).await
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

    /// The project `Atlas` on `connection`.
    fn atlas(connection: Connection) -> Target {
        Target::new(connection, "Atlas")
    }

    /// The project `Atlas` of `DefaultCollection` on the local server at `port`.
    fn local(scheme: &str, port: u16) -> Target {
        atlas(Connection {
            server_url: format!("{scheme}://127.0.0.1:{port}"),
            collection: "DefaultCollection".into(),
            allow_http: scheme == "http",
            ..Connection::default()
        })
    }

    /// A local server for `connections` connections, one request each, answered with the
    /// status line and JSON body `answer` gives for the request's text. Returns its port and,
    /// once done, the first line of each request.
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

    /// Plain-HTTP local server with canned answers: probe once, remember the version after a
    /// 404 (not only after a 2xx), send the PAT header.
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

    /// Azure DevOps Services answers a wrong token with a 302 to sign-in that carries
    /// `WWW-Authenticate`: the auth error, the redirect not followed. A bare 302 still points
    /// at the address.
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
        // One request each: neither redirect was followed.
        let seen = server.await.unwrap();
        assert_eq!(
            seen,
            [
                "GET /DefaultCollection/_apis/projects?api-version=7.1 HTTP/1.1",
                "GET /DefaultCollection/Atlas/_apis/wit/fields?api-version=7.1 HTTP/1.1",
            ]
        );
    }

    /// A Bearer authenticator whose token `renew` replaces: `old` until refused, then `new`.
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

    /// Entra ID: a token Services refuses (302 with a challenge, or 401) is renewed once and
    /// the request sent again; a second refusal is the auth error. Diagnose mode: no token
    /// reaches the trace, even when the server echoes it.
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
        // Refused with the new token too: renewed once more at most, then the auth error.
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
        assert!(trace.contains("302"), "{trace}");
    }

    /// Entra ID: the Bearer token never reaches a server that is not Azure DevOps Services
    /// over HTTPS, whatever the settings say: a local plain-HTTP server gets no connection,
    /// neither from an Entra ID connection to it nor from an Entra authenticator handed to a
    /// transport for another kind of connection.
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
        // A token connection given the Entra authenticator: refused all the same (the
        // authenticator's `begin` checks the host again, `entra::tests`).
        let err = HttpTransport::new(&local("http", port), &auth)
            .err()
            .unwrap();
        assert_eq!(err.code, ErrorCode::Blocked, "{}", err.message);
        assert!(!server.await.unwrap(), "the local server got a connection");
    }

    /// An Entra authenticator still in use after the settings changed to a token over plain
    /// HTTP to a Services host name (e.g. reloaded mid-refresh): the transport refuses the
    /// target, so an HTTP proxy every request would go through never sees a Bearer header.
    #[tokio::test]
    async fn entra_authenticator_is_refused_for_plain_http_whatever_the_connection_says() {
        use crate::infra::auth::entra::identity::testing::{token_body, FakeIdentity};
        use crate::infra::auth::entra::EntraAuthenticator;
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let proxy = format!("http://127.0.0.1:{}", listener.local_addr().unwrap().port());
        // Answers whatever comes through the proxy; true if a request carried a Bearer token.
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

    /// A server that echoes the token back bare (and in its `Basic` forms) in an error
    /// message: none of them reaches the error.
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
        let wrong = PatAuthenticator::new(Some(&Secret::new("synthetic-wrong-pat"))).unwrap();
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
