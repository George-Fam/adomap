//! The Microsoft identity platform client (security-sensitive): the only requests adomap
//! makes outside Azure DevOps, for Entra ID sign-in.
//!
//! - Allowlist (`check_identity_request`), applied to every request before it is sent: `POST`
//!   only, `https://login.microsoftonline.com` (default port, no user information, query or
//!   fragment), path `/organizations/oauth2/v2.0/{devicecode|token}`. Nothing else. The
//!   `authorize` endpoint is for the system browser and never fetched here: the desktop app's
//!   browser sign-in builds its address from constants and checks it (`check_authorize_url`)
//!   before opening it. The Azure DevOps allowlist (`request::check_allowed`) is a separate
//!   one and does not change for these.
//! - Its own reqwest client: TLS verified against the OS trust store, HTTPS only, redirects
//!   not followed, no cookies, no `Referer`, a response body read up to `MAX_BODY_BYTES` and
//!   no further. The Azure DevOps CA file does not apply here.
//! - Work and school accounts only (the `organizations` authority): Azure DevOps does not take
//!   a personal Microsoft account through Entra ID. The identity platform's error for one is
//!   recognised by its `AADSTS` code (`PERSONAL_ACCOUNT_CODES`) and explained.
//! - A directory that blocks the device code flow (security defaults, or a conditional access
//!   policy) is recognised by its `AADSTS` code at the device code start and poll only
//!   (`DEVICE_CODE_BLOCKED_CODES`) and gives `DEVICE_CODE_BLOCKED`; each host adds its advice.
//! - The verification address shown to the user must be HTTPS on `microsoft.com`,
//!   `*.microsoft.com` or `*.microsoftonline.com` (`verification_address`).
//! - OAuth 2.0 requests and responses through the `oauth2` crate (device authorization and
//!   refresh); the device code poll is one request at a time, so the caller decides when to
//!   poll again (`Poll`).
//! - Never traced, never logged. An error message holds the OAuth error code and the
//!   `AADSTS` number only, never a response body or `error_description` (it may name the
//!   user or the tenant), and never a token or the device code.
use std::fmt;
use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

use oauth2::basic::{BasicClient, BasicErrorResponse, BasicTokenResponse};
use oauth2::http::{self, header, Method};
use oauth2::url::{form_urlencoded, Url};
use oauth2::{
    AuthUrl, AuthorizationCode, ClientId, CsrfToken, DeviceAuthorizationUrl,
    DeviceCodeErrorResponse, ErrorResponse, HttpRequest, HttpResponse, PkceCodeChallenge,
    PkceCodeVerifier, RedirectUrl, RefreshToken, RequestTokenError, Scope,
    StandardDeviceAuthorizationResponse, TokenResponse, TokenUrl,
};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::services::ports::BoxFuture;

use adomap_core::azure_devops::request::{with_detail, NetworkFailure};

/// adomap's public client app registration (not a secret): accounts in any organizational
/// directory (work and school accounts only), public client flows allowed.
pub const CLIENT_ID: &str = "5938dc2c-87c3-4e5c-9c57-17302a0da8b2";
/// Azure DevOps (resource `499b84ac-1321-427f-aa17-267ca6975798`), with the permissions the
/// app registration has (delegated `user_impersonation`).
pub const AZURE_DEVOPS_SCOPE: &str = "499b84ac-1321-427f-aa17-267ca6975798/.default";
/// A refresh token comes only with this scope.
const OFFLINE_ACCESS: &str = "offline_access";
/// The Microsoft identity platform host, the only one the client sends to.
pub const IDENTITY_HOST: &str = "login.microsoftonline.com";
/// The authority used, the only one the allowlist admits: work and school accounts.
pub const TENANT: &str = "organizations";
/// `AADSTS` codes of the identity platform's refusals of a personal Microsoft account
/// (50020: not in the tenant; 500200: personal accounts not supported; 9002331 and 90133 as
/// the maintainer listed them). Matched by number only, never by the description's words.
const PERSONAL_ACCOUNT_CODES: [u64; 4] = [50020, 500200, 9002331, 90133];
/// `AADSTS` codes of a directory's refusal of the device code flow (530035: blocked by
/// security defaults; 53003: blocked by a conditional access policy, such as an
/// authentication flows policy). Matched by number only, and only at the device code start
/// and poll: elsewhere these codes have other causes.
const DEVICE_CODE_BLOCKED_CODES: [u64; 2] = [530035, 53003];
/// The message of a directory's refusal of the device code flow, without the advice: each
/// host adds its own (`device_code_blocked`).
pub const DEVICE_CODE_BLOCKED: &str = "Your directory blocks device code sign-in.";
/// Endpoints the allowlist admits, under `/{tenant}/oauth2/v2.0/`.
const ALLOWED_ENDPOINTS: [&str; 2] = ["devicecode", "token"];
const DEVICE_CODE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
/// Upper bound for a response body; the identity platform's are a few KiB.
const MAX_BODY_BYTES: usize = 256 * 1024;
/// Access token lifetime assumed when the response gives none.
const DEFAULT_LIFETIME: Duration = Duration::from_secs(3600);
/// Poll interval assumed when the device authorization gives none (RFC 8628: 5 s).
const DEFAULT_INTERVAL: Duration = Duration::from_secs(5);
/// Added to the poll interval after `slow_down` (RFC 8628).
pub const SLOW_DOWN_STEP: Duration = Duration::from_secs(5);

/// `https://login.microsoftonline.com/{tenant}/oauth2/v2.0/{endpoint}`.
pub fn endpoint_url(tenant: &str, endpoint: &str) -> String {
    format!("https://{IDENTITY_HOST}/{tenant}/oauth2/v2.0/{endpoint}")
}

fn blocked(reason: &str) -> AppError {
    AppError::new(
        ErrorCode::Blocked,
        format!("Blocked a sign-in request outside the Microsoft identity allowlist: {reason}."),
    )
}

/// The identity platform allowlist. Returns the URL to send to.
pub fn check_identity_request(method: &Method, uri: &str) -> Result<Url, AppError> {
    if method != Method::POST {
        return Err(blocked("only POST is allowed"));
    }
    let url = Url::parse(uri).map_err(|_| blocked("not a valid URL"))?;
    if url.scheme() != "https" {
        return Err(blocked("HTTPS is required"));
    }
    if url.host_str() != Some(IDENTITY_HOST) || url.port().is_some() {
        return Err(blocked("not the Microsoft identity platform host"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(blocked("user information is not allowed"));
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err(blocked("a query or fragment is not allowed"));
    }
    let segments: Vec<&str> = url.path().split('/').collect();
    let allowed = matches!(
        segments.as_slice(),
        ["", tenant, "oauth2", "v2.0", endpoint]
            if *tenant == TENANT && ALLOWED_ENDPOINTS.contains(endpoint)
    );
    if !allowed {
        return Err(blocked("not a device code or token endpoint"));
    }
    Ok(url)
}

/// The identity client in use.
pub type Http = Arc<dyn IdentityHttp>;

/// Sends one identity request. The real one is `ReqwestIdentity`; tests serve canned answers.
pub trait IdentityHttp: Send + Sync {
    /// `url` passed the allowlist; `body` is the form-encoded request body.
    fn send(&self, url: Url, body: Vec<u8>) -> BoxFuture<'_, Result<HttpResponse, AppError>>;
}

/// The real identity client: reqwest with rustls and the OS trust store.
pub struct ReqwestIdentity {
    client: reqwest::Client,
}

/// The process's identity client, made on first use.
pub fn shared_http() -> Result<Http, AppError> {
    static CLIENT: OnceLock<Result<Arc<ReqwestIdentity>, AppError>> = OnceLock::new();
    CLIENT
        .get_or_init(|| ReqwestIdentity::new().map(Arc::new))
        .clone()
        .map(|c| c as Http)
}

impl ReqwestIdentity {
    fn new() -> Result<Self, AppError> {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .referer(false)
            .https_only(true)
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .user_agent(concat!("adomap/", env!("CARGO_PKG_VERSION")))
            .build()
            .map_err(|_| {
                AppError::new(
                    ErrorCode::Tls,
                    "Could not set up secure connections to the Microsoft sign-in service.",
                )
            })?;
        Ok(ReqwestIdentity { client })
    }
}

/// The innermost error cause, as raw text (redacted by `with_detail`).
fn innermost_cause(err: &(dyn std::error::Error + 'static)) -> String {
    let mut last = None;
    let mut current = err.source();
    while let Some(e) = current {
        last = Some(e.to_string());
        current = e.source();
    }
    last.unwrap_or_default()
}

fn network_error(err: reqwest::Error) -> AppError {
    let err = err.without_url();
    let failure = if err.is_timeout() {
        NetworkFailure::Timeout
    } else if err.is_connect() {
        NetworkFailure::Connect
    } else {
        NetworkFailure::Broken
    };
    let message = match failure {
        NetworkFailure::Timeout => "The Microsoft sign-in service did not answer in time.",
        NetworkFailure::Connect => {
            "Could not connect to the Microsoft sign-in service (login.microsoftonline.com)."
        }
        _ => "The connection to the Microsoft sign-in service failed.",
    };
    let detail = if failure == NetworkFailure::Timeout {
        String::new()
    } else {
        innermost_cause(&err)
    };
    AppError::new(ErrorCode::Network, with_detail(message, &detail))
}

impl IdentityHttp for ReqwestIdentity {
    fn send(&self, url: Url, body: Vec<u8>) -> BoxFuture<'_, Result<HttpResponse, AppError>> {
        Box::pin(async move {
            // Only what this module sets: no header from elsewhere goes out.
            let response = self
                .client
                .post(url)
                .header(reqwest::header::ACCEPT, "application/json")
                .header(
                    reqwest::header::CONTENT_TYPE,
                    "application/x-www-form-urlencoded",
                )
                .body(body)
                .send()
                .await
                .map_err(network_error)?;
            let status = response.status().as_u16();
            let content_type = response
                .headers()
                .get(reqwest::header::CONTENT_TYPE)
                .cloned();
            let bytes = read_capped(response, MAX_BODY_BYTES).await?;
            let mut out = http::Response::builder().status(status);
            if let Some(ct) = content_type.and_then(|v| v.to_str().ok().map(str::to_string)) {
                out = out.header(header::CONTENT_TYPE, ct);
            }
            out.body(bytes).map_err(|_| service_error(status))
        })
    }
}

/// The body of `response`, read chunk by chunk and given up as soon as it would pass `max`
/// bytes (a declared length is checked first), so an oversized answer is never held whole.
async fn read_capped(mut response: reqwest::Response, max: usize) -> Result<Vec<u8>, AppError> {
    let status = response.status().as_u16();
    let max_len = u64::try_from(max).unwrap_or(u64::MAX);
    if response.content_length().is_some_and(|n| n > max_len) {
        return Err(service_error(status));
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if body.len() + chunk.len() > max {
            return Err(service_error(status));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

/// The error for an error the authorization endpoint sent back to the browser sign-in's
/// redirect (`error`, `error_description`): a personal Microsoft account by its `AADSTS` code,
/// else as `oauth_error` (the code and the number only).
pub fn redirect_error(code: &str, description: Option<&str>) -> AppError {
    if aadsts_number(description).is_some_and(|n| PERSONAL_ACCOUNT_CODES.contains(&n)) {
        return personal_account_error();
    }
    oauth_error(code, description)
}

/// The error for a personal Microsoft account, which Azure DevOps does not take through
/// Entra ID.
pub fn personal_account_error() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "Entra sign-in needs a work or school account. For an organization owned by a personal Microsoft account, use a personal access token.",
    )
}

/// The error for a directory that blocks the device code flow, before the host's advice.
fn device_code_blocked_error() -> AppError {
    AppError::new(ErrorCode::Auth, DEVICE_CODE_BLOCKED)
}

/// `err` with `advice` added when it is a directory's refusal of the device code flow,
/// unchanged otherwise.
pub fn device_code_blocked(err: AppError, advice: &str) -> AppError {
    if err.message == DEVICE_CODE_BLOCKED {
        AppError::new(err.code, format!("{DEVICE_CODE_BLOCKED} {advice}"))
    } else {
        err
    }
}

/// The `AADSTS` codes of an error response: the `error_codes` numbers and the `AADSTS`
/// number of `error_description` (never its words).
fn error_codes(body: &[u8]) -> Vec<u64> {
    #[derive(serde::Deserialize)]
    struct Codes {
        #[serde(default)]
        error_codes: Vec<u64>,
        #[serde(default)]
        error_description: Option<String>,
    }
    let Ok(codes) = serde_json::from_slice::<Codes>(body) else {
        return Vec::new();
    };
    let from_description = aadsts_number(codes.error_description.as_deref());
    codes
        .error_codes
        .into_iter()
        .chain(from_description)
        .collect()
}

/// Which request of the device code flow a request is, if any.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Flow {
    DeviceCode,
    Other,
}

/// Sends one checked identity request. An error answer that refuses a personal Microsoft
/// account becomes `personal_account_error`, and one of the device code flow that the
/// directory blocks becomes `device_code_blocked_error`, whatever the OAuth error code.
async fn send_checked(
    http: &Http,
    url: Url,
    body: Vec<u8>,
    flow: Flow,
) -> Result<HttpResponse, AppError> {
    let response = http.send(url, body).await?;
    if response.status().is_client_error() {
        let codes = error_codes(response.body());
        if codes.iter().any(|c| PERSONAL_ACCOUNT_CODES.contains(c)) {
            return Err(personal_account_error());
        }
        if flow == Flow::DeviceCode && codes.iter().any(|c| DEVICE_CODE_BLOCKED_CODES.contains(c)) {
            return Err(device_code_blocked_error());
        }
    }
    Ok(response)
}

/// The verification address as shown: HTTPS, default port, no user information, on
/// `microsoft.com`, `*.microsoft.com` or `*.microsoftonline.com`. `None` otherwise.
pub fn verification_address(raw: &str) -> Option<String> {
    let url = Url::parse(raw.trim()).ok()?;
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let Some(oauth2::url::Host::Domain(host)) = url.host() else {
        return None;
    };
    let microsoft = host == "microsoft.com"
        || host.ends_with(".microsoft.com")
        || host.ends_with(".microsoftonline.com");
    microsoft.then(|| url.to_string())
}

/// The error type the `oauth2` crate needs from an HTTP client: an `AppError` inside.
#[derive(Debug)]
pub struct SendError(AppError);

impl fmt::Display for SendError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0.message)
    }
}

impl std::error::Error for SendError {}

/// The HTTP client the `oauth2` requests run on. Every identity request goes through it:
/// the allowlist, then the client; only the checked URL and the body are passed on.
struct Checked(Http, Flow);

impl<'c> oauth2::AsyncHttpClient<'c> for Checked {
    type Error = SendError;
    type Future = BoxFuture<'c, Result<HttpResponse, SendError>>;

    fn call(&'c self, request: HttpRequest) -> Self::Future {
        let checked = check_identity_request(request.method(), &request.uri().to_string());
        let body = request.into_body();
        let http = self.0.clone();
        let flow = self.1;
        Box::pin(async move {
            let url = checked.map_err(SendError)?;
            send_checked(&http, url, body, flow)
                .await
                .map_err(SendError)
        })
    }
}

/// Tokens from the token endpoint. Held in memory only.
pub struct Tokens {
    pub access: Secret,
    pub lifetime: Duration,
    /// A new refresh token, when the response has one.
    pub refresh: Option<Secret>,
}

impl fmt::Debug for Tokens {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Tokens(<redacted>)")
    }
}

fn tokens(response: &BasicTokenResponse) -> Tokens {
    Tokens {
        access: Secret::new(response.access_token().secret().as_str()),
        lifetime: response
            .expires_in()
            .filter(|d| !d.is_zero())
            .unwrap_or(DEFAULT_LIFETIME),
        refresh: response
            .refresh_token()
            .map(|r| Secret::new(r.secret().as_str()))
            .filter(|r| !r.expose().is_empty()),
    }
}

/// A started device code sign-in. The device code is a secret; the user code and the
/// verification URL are for the user.
pub struct DeviceCode {
    device_code: Secret,
    pub user_code: String,
    pub verification_uri: String,
    pub lifetime: Duration,
    pub interval: Duration,
}

impl fmt::Debug for DeviceCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DeviceCode")
            .field("user_code", &self.user_code)
            .field("verification_uri", &self.verification_uri)
            .finish_non_exhaustive()
    }
}

impl DeviceCode {
    /// What the user is asked to do, without the next step (each host words that).
    pub fn instruction(&self) -> String {
        format!(
            "To sign in to Azure DevOps with Microsoft Entra ID, open {} and enter the code {}.",
            self.verification_uri, self.user_code
        )
    }

    #[cfg(test)]
    pub fn for_test(device_code: &str, interval: Duration) -> Self {
        DeviceCode {
            device_code: Secret::new(device_code),
            user_code: "TESTCODE1".into(),
            verification_uri: "https://microsoft.com/devicelogin".into(),
            lifetime: Duration::from_secs(900),
            interval,
        }
    }
}

/// The result of one device code poll.
#[derive(Debug)]
pub enum Poll {
    /// Signed in.
    Done(Tokens),
    /// Not yet: poll again after the interval.
    Pending,
    /// Not yet, and poll less often: add `SLOW_DOWN_STEP` to the interval.
    SlowDown,
}

fn client() -> Result<
    BasicClient<
        oauth2::EndpointNotSet,
        oauth2::EndpointSet,
        oauth2::EndpointNotSet,
        oauth2::EndpointNotSet,
        oauth2::EndpointSet,
    >,
    AppError,
> {
    let config = |_| AppError::new(ErrorCode::Unexpected, "Invalid sign-in endpoint.");
    Ok(BasicClient::new(ClientId::new(CLIENT_ID.to_string()))
        .set_device_authorization_url(
            DeviceAuthorizationUrl::new(endpoint_url(TENANT, "devicecode")).map_err(config)?,
        )
        .set_token_uri(TokenUrl::new(endpoint_url(TENANT, "token")).map_err(config)?))
}

fn scopes() -> [Scope; 2] {
    [
        Scope::new(AZURE_DEVOPS_SCOPE.to_string()),
        Scope::new(OFFLINE_ACCESS.to_string()),
    ]
}

/// The `AADSTS` number of an `error_description`, if any (at most 9 digits).
fn aadsts_number(description: Option<&str>) -> Option<u64> {
    let text = description?;
    let at = text.find("AADSTS")?;
    let digits: String = text[at + 6..]
        .chars()
        .take_while(char::is_ascii_digit)
        .take(9)
        .collect();
    digits.parse().ok()
}

/// ` (AADSTS<digits>)` from an `error_description`, or nothing. Only the number: the rest of
/// the text may name the user, the tenant or the request.
fn aadsts(description: Option<&str>) -> String {
    aadsts_number(description)
        .map(|n| format!(" (AADSTS{n})"))
        .unwrap_or_default()
}

/// An OAuth error code as shown: lower-case letters and `_`, at most 40 characters.
fn shown_code(code: &str) -> String {
    let ok = !code.is_empty()
        && code.len() <= 40
        && code.chars().all(|c| c.is_ascii_lowercase() || c == '_');
    if ok {
        code.to_string()
    } else {
        "unknown error".to_string()
    }
}

/// The error for an OAuth error response (`error`, `error_description`).
pub fn oauth_error(code: &str, description: Option<&str>) -> AppError {
    let number = aadsts(description);
    match code {
        // The refresh token is expired or revoked, or needs a new interactive sign-in (MFA,
        // consent, a password change): only a new sign-in helps.
        "invalid_grant" | "interaction_required" | "consent_required" | "login_required" => {
            AppError::new(
                ErrorCode::NoToken,
                format!("The Entra ID sign-in has expired or is no longer valid{number}. Sign in again."),
            )
        }
        "access_denied" | "authorization_declined" => AppError::new(
            ErrorCode::Auth,
            format!("The Entra ID sign-in was declined{number}."),
        ),
        "expired_token" | "code_expired" => AppError::new(
            ErrorCode::Auth,
            format!("The sign-in code expired before the sign-in was finished{number}. Start again."),
        ),
        "bad_verification_code" => AppError::new(
            ErrorCode::Auth,
            format!("Microsoft Entra ID did not recognise the sign-in code{number}. Start again."),
        ),
        "invalid_client" | "unauthorized_client" => AppError::new(
            ErrorCode::Auth,
            format!("Microsoft Entra ID refused adomap's app registration{number}: your organization may need to allow it, or an administrator to consent to it."),
        ),
        "invalid_scope" => AppError::new(
            ErrorCode::Auth,
            format!("Microsoft Entra ID refused the Azure DevOps permission{number}."),
        ),
        "temporarily_unavailable" | "server_error" => AppError::new(
            ErrorCode::Server,
            format!("The Microsoft sign-in service is unavailable{number}. Try again later."),
        ),
        other => AppError::new(
            ErrorCode::Auth,
            format!("Microsoft Entra ID refused the sign-in ({}){number}.", shown_code(other)),
        ),
    }
}

fn service_error(status: u16) -> AppError {
    let code = if status >= 500 {
        ErrorCode::Server
    } else {
        ErrorCode::Auth
    };
    AppError::new(
        code,
        format!("The Microsoft sign-in service gave an unexpected answer (HTTP {status})."),
    )
}

/// The `AppError` of a failed `oauth2` request. Never the response body (`Parse` holds it)
/// nor the error's text.
fn request_error<T: ErrorResponse + 'static>(
    err: RequestTokenError<SendError, T>,
    describe: impl Fn(&T) -> (String, Option<String>),
) -> AppError {
    match err {
        RequestTokenError::ServerResponse(response) => {
            let (code, description) = describe(&response);
            oauth_error(&code, description.as_deref())
        }
        RequestTokenError::Request(SendError(e)) => e,
        RequestTokenError::Parse(..) | RequestTokenError::Other(_) => AppError::new(
            ErrorCode::Server,
            "The Microsoft sign-in service gave an answer adomap could not read.",
        ),
    }
}

fn basic_error(e: &BasicErrorResponse) -> (String, Option<String>) {
    (
        e.error().as_ref().to_string(),
        e.error_description().cloned(),
    )
}

fn device_error(e: &DeviceCodeErrorResponse) -> (String, Option<String>) {
    (
        e.error().as_ref().to_string(),
        e.error_description().cloned(),
    )
}

/// The `Host` of the browser sign-in's redirect to the loopback listener on `port`: the
/// loopback IP literal, not `localhost` (RFC 8252 8.3).
pub fn loopback_host(port: u16) -> String {
    format!("127.0.0.1:{port}")
}

/// The browser sign-in's redirect address for the loopback listener on `port`. As the app
/// registration has it (`http://127.0.0.1`); the identity platform ignores the port of a
/// loopback address.
pub fn loopback_redirect(port: u16) -> String {
    format!("http://{}", loopback_host(port))
}

/// A browser sign-in ready to open: the authorization address, the `state` the redirect must
/// carry back, and the PKCE verifier for the code exchange. `state` and the verifier stay in
/// this process.
pub struct Authorization {
    pub url: Url,
    pub state: Secret,
    pub verifier: PkceCodeVerifier,
    pub port: u16,
}

impl fmt::Debug for Authorization {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("Authorization(<redacted>)")
    }
}

fn redirect_url(port: u16) -> Result<RedirectUrl, AppError> {
    RedirectUrl::new(loopback_redirect(port))
        .map_err(|_| AppError::new(ErrorCode::Unexpected, "Invalid sign-in redirect address."))
}

/// The authorization code request for the listener on `port` (RFC 6749 4.1, PKCE S256 per
/// RFC 7636, a random `state`), checked by `check_authorize_url`.
pub fn authorize(port: u16) -> Result<Authorization, AppError> {
    let config = |_| AppError::new(ErrorCode::Unexpected, "Invalid sign-in endpoint.");
    let client = BasicClient::new(ClientId::new(CLIENT_ID.to_string()))
        .set_auth_uri(AuthUrl::new(endpoint_url(TENANT, "authorize")).map_err(config)?)
        .set_redirect_uri(redirect_url(port)?);
    let (challenge, verifier) = PkceCodeChallenge::new_random_sha256();
    let (url, state) = client
        .authorize_url(CsrfToken::new_random)
        .add_scopes(scopes())
        .set_pkce_challenge(challenge)
        .url();
    check_authorize_url(&url, port)?;
    Ok(Authorization {
        url,
        state: Secret::new(state.secret().as_str()),
        verifier,
        port,
    })
}

/// The browser sign-in's address, before it is opened: `https://login.microsoftonline.com/
/// organizations/oauth2/v2.0/authorize` (default port, no user information or fragment) with
/// exactly these parameters, once each: `response_type=code`, adomap's `client_id`, the
/// Azure DevOps scopes, `redirect_uri` the loopback listener on `port`, a `state`, and a
/// `code_challenge` with `code_challenge_method=S256`.
pub fn check_authorize_url(url: &Url, port: u16) -> Result<(), AppError> {
    if url.scheme() != "https" {
        return Err(blocked("HTTPS is required"));
    }
    if url.host_str() != Some(IDENTITY_HOST) || url.port().is_some() {
        return Err(blocked("not the Microsoft identity platform host"));
    }
    if !url.username().is_empty() || url.password().is_some() || url.fragment().is_some() {
        return Err(blocked("user information or a fragment is not allowed"));
    }
    if url.path() != format!("/{TENANT}/oauth2/v2.0/authorize") {
        return Err(blocked("not the authorization endpoint"));
    }
    let scope = scopes().map(|s| s.to_string()).join(" ");
    let redirect = loopback_redirect(port);
    let mut seen = Vec::new();
    for (name, value) in url.query_pairs() {
        if seen.contains(&name) {
            return Err(blocked("a repeated parameter"));
        }
        let ok = match name.as_ref() {
            "response_type" => value == "code",
            "client_id" => value == CLIENT_ID,
            "scope" => value == scope.as_str(),
            "redirect_uri" => value == redirect.as_str(),
            "code_challenge_method" => value == "S256",
            "state" | "code_challenge" => {
                (16..=128).contains(&value.len())
                    && value
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
            }
            _ => false,
        };
        if !ok {
            return Err(blocked("an unexpected authorization parameter"));
        }
        seen.push(name);
    }
    if seen.len() != 7 {
        return Err(blocked("a missing authorization parameter"));
    }
    Ok(())
}

/// Tokens for the authorization `code` the browser sign-in received on the listener on
/// `port`, with the PKCE `verifier` (`grant_type=authorization_code`, through the allowlist).
/// Not an `async fn`, for the reason given at `poll_device_code`.
pub fn exchange_code(
    http: Http,
    code: Secret,
    verifier: PkceCodeVerifier,
    port: u16,
) -> BoxFuture<'static, Result<Tokens, AppError>> {
    let code = AuthorizationCode::new(code.expose().to_string());
    Box::pin(exchange_with(http, code, verifier, port))
}

async fn exchange_with(
    http: Http,
    code: AuthorizationCode,
    verifier: PkceCodeVerifier,
    port: u16,
) -> Result<Tokens, AppError> {
    let client = client()?.set_redirect_uri(redirect_url(port)?);
    let send = Checked(http, Flow::Other);
    let response = client
        .exchange_code(code)
        .set_pkce_verifier(verifier)
        .request_async(&send)
        .await
        .map_err(|e| request_error(e, basic_error))?;
    Ok(tokens(&response))
}

/// Starts a device code sign-in: `POST /devicecode` with the client id and the scopes.
pub fn start_device_code(http: Http) -> BoxFuture<'static, Result<DeviceCode, AppError>> {
    Box::pin(start_with(http))
}

async fn start_with(http: Http) -> Result<DeviceCode, AppError> {
    let client = client()?;
    let send = Checked(http, Flow::DeviceCode);
    let response: StandardDeviceAuthorizationResponse = client
        .exchange_device_code()
        .add_scopes(scopes())
        .request_async(&send)
        .await
        .map_err(|e| request_error(e, basic_error))?;
    // Shown to the user as the place to sign in: a Microsoft HTTPS address only.
    let verification_uri =
        verification_address(response.verification_uri().as_str()).ok_or_else(|| {
            AppError::new(
                ErrorCode::Server,
                "The Microsoft sign-in service gave an unexpected sign-in address.",
            )
        })?;
    let user_code = response.user_code().secret().trim().to_string();
    if user_code.is_empty()
        || user_code.len() > 32
        || !user_code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err(AppError::new(
            ErrorCode::Server,
            "The Microsoft sign-in service gave an unexpected sign-in code.",
        ));
    }
    Ok(DeviceCode {
        device_code: Secret::new(response.device_code().secret().as_str()),
        user_code,
        verification_uri,
        lifetime: response.expires_in(),
        interval: if response.interval().is_zero() {
            DEFAULT_INTERVAL
        } else {
            response.interval()
        },
    })
}

/// One poll of the token endpoint for `device` (RFC 8628 3.4). The caller waits
/// `device.interval` (plus `SLOW_DOWN_STEP` per `SlowDown`) between polls.
///
/// Not an `async fn`: the futures of the identity requests own what they use, so they are
/// `Send` and `'static` (borrowed arguments trip a known limit of the compiler's `Send`
/// inference with the `oauth2` futures).
pub fn poll_device_code(
    http: Http,
    device: &DeviceCode,
) -> BoxFuture<'static, Result<Poll, AppError>> {
    let body = form_urlencoded::Serializer::new(String::new())
        .append_pair("grant_type", DEVICE_CODE_GRANT)
        .append_pair("client_id", CLIENT_ID)
        .append_pair("device_code", device.device_code.expose())
        .finish()
        .into_bytes();
    Box::pin(poll_with(http, body))
}

async fn poll_with(http: Http, body: Vec<u8>) -> Result<Poll, AppError> {
    let url = check_identity_request(&Method::POST, &endpoint_url(TENANT, "token"))?;
    let response = send_checked(&http, url, body, Flow::DeviceCode).await?;
    let status = response.status().as_u16();
    if status == 200 {
        let parsed: BasicTokenResponse =
            serde_json::from_slice(response.body()).map_err(|_| service_error(status))?;
        return Ok(Poll::Done(tokens(&parsed)));
    }
    let Ok(error) = serde_json::from_slice::<DeviceCodeErrorResponse>(response.body()) else {
        return Err(service_error(status));
    };
    let (code, description) = device_error(&error);
    match code.as_str() {
        "authorization_pending" => Ok(Poll::Pending),
        "slow_down" => Ok(Poll::SlowDown),
        _ => Err(oauth_error(&code, description.as_deref())),
    }
}

/// New tokens from `refresh_token` (`grant_type=refresh_token`).
/// Not an `async fn`, for the reason given at `poll_device_code`.
pub fn refresh(http: Http, refresh_token: &Secret) -> BoxFuture<'static, Result<Tokens, AppError>> {
    let token = RefreshToken::new(refresh_token.expose().to_string());
    Box::pin(refresh_with(http, token))
}

async fn refresh_with(http: Http, token: RefreshToken) -> Result<Tokens, AppError> {
    let client = client()?;
    let send = Checked(http, Flow::Other);
    let response = client
        .exchange_refresh_token(&token)
        .add_scopes(scopes())
        .request_async(&send)
        .await
        .map_err(|e| request_error(e, basic_error))?;
    Ok(tokens(&response))
}

/// The whole device code sign-in: start, `prompt` with the code, then poll every interval
/// (`sleep`) until the user signs in, declines, or the code expires. Returns the tokens.
pub async fn device_code_flow<S, F>(
    http: Http,
    prompt: impl FnOnce(&DeviceCode),
    sleep: S,
) -> Result<Tokens, AppError>
where
    S: Fn(Duration) -> F,
    F: Future<Output = ()>,
{
    let device = start_device_code(http.clone()).await?;
    prompt(&device);
    let mut interval = device.interval;
    let mut waited = Duration::ZERO;
    loop {
        if waited >= device.lifetime {
            return Err(oauth_error("expired_token", None));
        }
        sleep(interval).await;
        waited += interval;
        match poll_device_code(http.clone(), &device).await? {
            Poll::Done(tokens) => return Ok(tokens),
            Poll::Pending => {}
            Poll::SlowDown => interval += SLOW_DOWN_STEP,
        }
    }
}

#[cfg(test)]
pub mod testing {
    //! A fake identity platform: canned answers, the requests it got.
    use std::collections::VecDeque;
    use std::sync::Mutex;

    use super::*;

    #[derive(Default)]
    pub struct FakeIdentity {
        answers: Mutex<VecDeque<(u16, String)>>,
        pub requests: Mutex<Vec<(String, String)>>,
    }

    impl FakeIdentity {
        pub fn new(answers: &[(u16, &str)]) -> Arc<Self> {
            Arc::new(FakeIdentity {
                answers: Mutex::new(answers.iter().map(|(s, b)| (*s, b.to_string())).collect()),
                requests: Mutex::new(Vec::new()),
            })
        }

        pub fn requests(&self) -> Vec<(String, String)> {
            self.requests.lock().unwrap().clone()
        }
    }

    impl IdentityHttp for FakeIdentity {
        fn send(&self, url: Url, body: Vec<u8>) -> BoxFuture<'_, Result<HttpResponse, AppError>> {
            self.requests
                .lock()
                .unwrap()
                .push((url.to_string(), String::from_utf8(body).unwrap()));
            let next = self.answers.lock().unwrap().pop_front();
            Box::pin(async move {
                let (status, body) = next.expect("no canned answer left");
                Ok(http::Response::builder()
                    .status(status)
                    .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
                    .body(body.into_bytes())
                    .unwrap())
            })
        }
    }

    /// A token response with these synthetic values.
    pub fn token_body(access: &str, refresh: Option<&str>, expires_in: u64) -> String {
        let refresh = refresh
            .map(|r| format!(r#","refresh_token":"{r}""#))
            .unwrap_or_default();
        format!(
            r#"{{"token_type":"Bearer","scope":"{AZURE_DEVOPS_SCOPE}","expires_in":{expires_in},"ext_expires_in":{expires_in},"access_token":"{access}"{refresh}}}"#
        )
    }

    /// An OAuth error response as the identity platform words it.
    pub fn error_body(code: &str, aadsts: &str) -> String {
        format!(
            r#"{{"error":"{code}","error_description":"{aadsts}: synthetic description for someone@example.test. Trace ID: 00000000-0000-0000-0000-000000000000","error_codes":[1],"timestamp":"2026-12-20 00:00:00Z","trace_id":"00000000-0000-0000-0000-000000000000","correlation_id":"00000000-0000-0000-0000-000000000000"}}"#
        )
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::testing::{error_body, token_body, FakeIdentity};
    use super::*;

    fn block<F: Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(f)
    }

    #[test]
    fn allowlist_admits_only_the_device_code_and_token_endpoints() {
        for url in [
            "https://login.microsoftonline.com/organizations/oauth2/v2.0/devicecode",
            "https://login.microsoftonline.com/organizations/oauth2/v2.0/token",
        ] {
            assert!(check_identity_request(&Method::POST, url).is_ok(), "{url}");
        }
        for (method, url) in [
            (Method::GET, "https://login.microsoftonline.com/organizations/oauth2/v2.0/token"),
            (Method::PUT, "https://login.microsoftonline.com/organizations/oauth2/v2.0/token"),
            (Method::POST, "http://login.microsoftonline.com/organizations/oauth2/v2.0/token"),
            (Method::POST, "https://login.microsoftonline.com:8443/organizations/oauth2/v2.0/token"),
            (Method::POST, "https://login.microsoftonline.com.example.test/organizations/oauth2/v2.0/token"),
            (Method::POST, "https://evil.example.test/organizations/oauth2/v2.0/token"),
            (Method::POST, "https://user:pw@login.microsoftonline.com/organizations/oauth2/v2.0/token"),
            (Method::POST, "https://login.microsoftonline.com/organizations/oauth2/v2.0/token?x=1"),
            (Method::POST, "https://login.microsoftonline.com/organizations/oauth2/v2.0/token#x"),
            (Method::POST, "https://login.microsoftonline.com/common/oauth2/v2.0/token"),
            (Method::POST, "https://login.microsoftonline.com/common/oauth2/v2.0/devicecode"),
            (Method::POST, "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"),
            (Method::POST, "https://login.microsoftonline.com/00000000-0000-0000-0000-000000000000/oauth2/v2.0/token"),
            (Method::POST, "https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize"),
            (Method::POST, "https://login.microsoftonline.com/organizations/oauth2/v2.0/logout"),
            (Method::POST, "https://login.microsoftonline.com/organizations/oauth2/token"),
            (Method::POST, "https://login.microsoftonline.com/organizations/oauth2/v2.0/token/x"),
            (Method::POST, "https://login.microsoftonline.com/organizations/oauth2/v2.0/%74oken"),
            (Method::POST, "https://login.microsoftonline.com/organizations/x/../oauth2/v2.0/token/.."),
            (Method::POST, "https://dev.azure.com/organizations/oauth2/v2.0/token"),
        ] {
            let err = check_identity_request(&method, url).unwrap_err();
            assert_eq!(err.code, ErrorCode::Blocked, "{method} {url}");
        }
    }

    #[test]
    fn device_code_start_sends_the_client_and_scopes_and_reads_the_answer() {
        let fake = FakeIdentity::new(&[(
            200,
            r#"{"user_code":"ABCD1234","device_code":"synthetic-device-code","verification_uri":"https://microsoft.com/devicelogin","expires_in":900,"interval":5,"message":"To sign in, use a web browser."}"#,
        )]);
        let device = block(start_device_code(fake.clone())).unwrap();
        assert_eq!(device.user_code, "ABCD1234");
        assert_eq!(device.verification_uri, "https://microsoft.com/devicelogin");
        assert_eq!(
            (device.lifetime.as_secs(), device.interval.as_secs()),
            (900, 5)
        );
        assert!(!format!("{device:?}").contains("synthetic-device-code"));
        let requests = fake.requests();
        assert_eq!(requests[0].0, endpoint_url(TENANT, "devicecode"));
        assert!(requests[0].1.contains(&format!("client_id={CLIENT_ID}")));
        assert!(requests[0]
            .1
            .contains("scope=499b84ac-1321-427f-aa17-267ca6975798%2F.default+offline_access"));
        let msg = device.instruction();
        assert!(msg.contains("https://microsoft.com/devicelogin") && msg.contains("ABCD1234"));
    }

    #[test]
    fn device_code_start_refuses_an_address_that_is_not_microsoft_over_https() {
        for address in [
            "http://microsoft.com/devicelogin",
            "https://login.example.test/device",
            "https://microsoft.com.example.test/devicelogin",
            "https://example.test/.microsoft.com",
            "https://user@microsoft.com/devicelogin",
            "https://microsoft.com:8443/devicelogin",
            "https://microsoftonline.com/devicelogin",
            "https://notmicrosoft.com/devicelogin",
        ] {
            let body = format!(
                r#"{{"user_code":"ABCD1234","device_code":"d","verification_uri":"{address}","expires_in":900,"interval":5}}"#
            );
            let fake = FakeIdentity::new(&[(200, &body)]);
            let err = block(start_device_code(fake.clone())).unwrap_err();
            assert_eq!(err.code, ErrorCode::Server, "{address}");
            assert!(!err.message.contains(address), "{address}");
        }
        for address in [
            "https://microsoft.com/devicelogin",
            "https://www.microsoft.com/link",
            "https://login.microsoftonline.com/common/oauth2/deviceauth",
        ] {
            assert_eq!(verification_address(address).as_deref(), Some(address));
        }
    }

    /// A personal Microsoft account: recognised by its `AADSTS` code at the start, at a
    /// poll and at a renewal, whatever the OAuth error code and the words of the description.
    #[test]
    fn a_personal_account_is_recognised_by_code_and_explained() {
        let msa = |code: u64| {
            format!(
                r#"{{"error":"invalid_grant","error_description":"synthetic words for someone@example.test","error_codes":[{code}],"trace_id":"00000000-0000-0000-0000-000000000000"}}"#
            )
        };
        let wanted = personal_account_error().message;
        assert!(wanted.contains("work or school account"));
        assert!(wanted.contains("personal access token"));
        let fake = FakeIdentity::new(&[(400, &msa(500200))]);
        assert_eq!(block(start_device_code(fake)).unwrap_err().message, wanted);
        let device = DeviceCode::for_test("synthetic-device-code", Duration::from_secs(5));
        let fake = FakeIdentity::new(&[
            (400, &msa(50020)),
            (400, &error_body("access_denied", "AADSTS9002331")),
            (400, &msa(90133)),
        ]);
        for _ in 0..3 {
            let err = block(poll_device_code(fake.clone(), &device)).unwrap_err();
            assert_eq!((err.code, err.message), (ErrorCode::Auth, wanted.clone()));
        }
        let rt = Secret::new("synthetic-refresh-1");
        let fake = FakeIdentity::new(&[
            (400, &msa(50020)),
            // Another code, even with words that speak of a personal account: not this error.
            (
                400,
                r#"{"error":"invalid_grant","error_description":"AADSTS70000: personal Microsoft account","error_codes":[70000]}"#,
            ),
        ]);
        assert_eq!(
            block(refresh(fake.clone(), &rt)).unwrap_err().message,
            wanted
        );
        let other = block(refresh(fake, &rt)).unwrap_err();
        assert_eq!(other.code, ErrorCode::NoToken);
        assert_ne!(other.message, wanted);
    }

    /// A directory that blocks the device code flow: recognised by its `AADSTS` code at the
    /// start and at a poll, whatever the OAuth error code; not at a renewal.
    #[test]
    fn a_blocked_device_code_flow_is_recognised_by_code_at_start_and_poll_only() {
        let blocked = |code: u64| {
            format!(
                r#"{{"error":"invalid_request","error_description":"synthetic words","error_codes":[{code}]}}"#
            )
        };
        let fake = FakeIdentity::new(&[(400, &blocked(530035))]);
        let err = block(start_device_code(fake)).unwrap_err();
        assert_eq!(
            (err.code, err.message.as_str()),
            (ErrorCode::Auth, DEVICE_CODE_BLOCKED)
        );
        let device = DeviceCode::for_test("synthetic-device-code", Duration::from_secs(5));
        let fake = FakeIdentity::new(&[
            (400, &blocked(53003)),
            (400, &error_body("access_denied", "AADSTS530035")),
        ]);
        for _ in 0..2 {
            let err = block(poll_device_code(fake.clone(), &device)).unwrap_err();
            assert_eq!(err.message, DEVICE_CODE_BLOCKED);
        }
        let fake = FakeIdentity::new(&[(400, &error_body("invalid_grant", "AADSTS53003"))]);
        let err = block(refresh(fake, &Secret::new("synthetic-refresh"))).unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        let advised = device_code_blocked(device_code_blocked_error(), "Advice.");
        assert_eq!(advised.message, format!("{DEVICE_CODE_BLOCKED} Advice."));
        let other = device_code_blocked(personal_account_error(), "Advice.");
        assert_eq!(other.message, personal_account_error().message);
    }

    /// The response body is read up to the cap and no further: an endless answer fails fast,
    /// with or without a declared length.
    #[tokio::test]
    async fn the_body_cap_applies_while_reading() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            for declared in [None, Some(MAX_BODY_BYTES * 4), Some(10)] {
                let (mut socket, _) = listener.accept().await.unwrap();
                let mut buf = vec![0u8; 4096];
                let _ = socket.read(&mut buf).await;
                let length = declared
                    .map(|n| format!("content-length: {n}\r\n"))
                    .unwrap_or_default();
                let head = format!("HTTP/1.1 200 OK\r\n{length}connection: close\r\n\r\n");
                if socket.write_all(head.as_bytes()).await.is_err() {
                    continue;
                }
                let chunk = vec![b'x'; 8192];
                let mut sent = 0;
                while declared.is_none_or(|n| sent < n) {
                    let take = declared.map_or(chunk.len(), |n| chunk.len().min(n - sent));
                    if socket.write_all(&chunk[..take]).await.is_err() {
                        break;
                    }
                    sent += take;
                }
            }
        });
        // A plain client for the local test server only (the identity client is HTTPS only).
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = format!("http://127.0.0.1:{port}/");
        for _ in 0..2 {
            let response = client.get(&url).send().await.unwrap();
            let read = tokio::time::timeout(
                Duration::from_secs(10),
                read_capped(response, MAX_BODY_BYTES),
            )
            .await
            .expect("the cap did not stop the read");
            assert_eq!(read.unwrap_err().code, ErrorCode::Auth);
        }
        let response = client.get(&url).send().await.unwrap();
        assert_eq!(
            read_capped(response, MAX_BODY_BYTES).await.unwrap().len(),
            10
        );
    }

    #[test]
    fn device_code_polls_map_pending_slow_down_expired_and_declined() {
        let device = DeviceCode::for_test("synthetic-device-code", Duration::from_secs(5));
        let fake = FakeIdentity::new(&[
            (400, &error_body("authorization_pending", "AADSTS70016")),
            (400, &error_body("slow_down", "AADSTS70016")),
            (400, &error_body("expired_token", "AADSTS70020")),
            (400, &error_body("authorization_declined", "AADSTS70000")),
            (400, &error_body("access_denied", "AADSTS70000")),
            (400, &error_body("bad_verification_code", "AADSTS70019")),
            (
                200,
                &token_body("synthetic-access", Some("synthetic-refresh"), 4000),
            ),
        ]);
        let poll = || block(poll_device_code(fake.clone(), &device));
        assert!(matches!(poll(), Ok(Poll::Pending)));
        assert!(matches!(poll(), Ok(Poll::SlowDown)));
        let expired = poll().unwrap_err();
        assert_eq!(expired.code, ErrorCode::Auth);
        assert!(expired.message.contains("expired") && expired.message.contains("AADSTS70020"));
        for _ in 0..2 {
            let declined = poll().unwrap_err();
            assert_eq!(declined.code, ErrorCode::Auth);
            assert!(
                declined.message.contains("declined"),
                "{}",
                declined.message
            );
        }
        assert_eq!(poll().unwrap_err().code, ErrorCode::Auth);
        let Ok(Poll::Done(tokens)) = poll() else {
            panic!("expected tokens");
        };
        assert_eq!(tokens.access.expose(), "synthetic-access");
        assert_eq!(tokens.refresh.unwrap().expose(), "synthetic-refresh");
        assert_eq!(tokens.lifetime.as_secs(), 4000);
        let (url, body) = &fake.requests()[0];
        assert_eq!(url, &endpoint_url(TENANT, "token"));
        assert!(body.contains("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code"));
        assert!(body.contains("device_code=synthetic-device-code"));
    }

    #[test]
    fn device_code_flow_waits_the_interval_and_slows_down() {
        let fake = FakeIdentity::new(&[
            (400, &error_body("authorization_pending", "AADSTS70016")),
            (400, &error_body("slow_down", "AADSTS70016")),
            (
                200,
                &token_body("synthetic-access", Some("synthetic-refresh"), 3600),
            ),
        ]);
        let start = r#"{"user_code":"ABCD1234","device_code":"d","verification_uri":"https://microsoft.com/devicelogin","expires_in":900,"interval":5}"#;
        let fake2 = FakeIdentity::new(&[(200, start)]);
        // Start from one fake, poll from the other: chain them.
        struct Chain(Arc<FakeIdentity>, Arc<FakeIdentity>);
        impl IdentityHttp for Chain {
            fn send(
                &self,
                url: Url,
                body: Vec<u8>,
            ) -> BoxFuture<'_, Result<HttpResponse, AppError>> {
                if url.path().ends_with("/devicecode") {
                    self.0.send(url, body)
                } else {
                    self.1.send(url, body)
                }
            }
        }
        let chain = Chain(fake2, fake.clone());
        let waits = Mutex::new(Vec::new());
        let mut shown = String::new();
        let tokens = block(device_code_flow(
            Arc::new(chain),
            |d| shown = d.instruction(),
            |d| {
                waits.lock().unwrap().push(d.as_secs());
                async {}
            },
        ))
        .unwrap();
        assert_eq!(tokens.access.expose(), "synthetic-access");
        assert_eq!(*waits.lock().unwrap(), vec![5, 5, 10]);
        assert!(shown.contains("ABCD1234"));
        assert_eq!(fake.requests().len(), 3);
    }

    #[test]
    fn refresh_sends_the_refresh_token_and_maps_errors_without_their_text() {
        let fake = FakeIdentity::new(&[
            (
                200,
                &token_body("synthetic-access-2", Some("synthetic-refresh-2"), 3600),
            ),
            (200, &token_body("synthetic-access-3", None, 3600)),
            (400, &error_body("invalid_grant", "AADSTS700082")),
            (400, &error_body("interaction_required", "AADSTS50076")),
            (400, &error_body("invalid_client", "AADSTS7000218")),
            (503, "<html>synthetic-refresh-1 unavailable</html>"),
            (
                200,
                r#"{"token_type":"Bearer","note":"synthetic-access-9 without access_token"}"#,
            ),
        ]);
        let rt = Secret::new("synthetic-refresh-1");
        let refresh = || block(refresh(fake.clone(), &rt));
        let first = refresh().unwrap();
        assert_eq!(first.access.expose(), "synthetic-access-2");
        assert_eq!(first.refresh.unwrap().expose(), "synthetic-refresh-2");
        assert!(refresh().unwrap().refresh.is_none());
        let (url, body) = &fake.requests()[0];
        assert_eq!(url, &endpoint_url(TENANT, "token"));
        assert!(
            body.contains("grant_type=refresh_token")
                && body.contains("refresh_token=synthetic-refresh-1")
        );
        assert!(body.contains(&format!("client_id={CLIENT_ID}")));
        let expired = refresh().unwrap_err();
        assert_eq!(expired.code, ErrorCode::NoToken);
        assert!(expired.message.contains("AADSTS700082"));
        let mfa = refresh().unwrap_err();
        assert_eq!(mfa.code, ErrorCode::NoToken);
        assert!(mfa.message.contains("AADSTS50076"));
        let client = refresh().unwrap_err();
        assert_eq!(client.code, ErrorCode::Auth);
        assert!(client.message.contains("app registration"));
        let unavailable = refresh().unwrap_err();
        assert_eq!(unavailable.code, ErrorCode::Server);
        let unreadable = refresh().unwrap_err();
        assert_eq!(unreadable.code, ErrorCode::Server);
        for e in [expired, mfa, client, unavailable, unreadable] {
            for leak in ["synthetic", "example.test", "Trace ID", "00000000"] {
                assert!(!e.message.contains(leak), "{leak} in {}", e.message);
            }
        }
    }

    #[test]
    fn oauth_error_codes_are_shown_only_when_plain() {
        let e = oauth_error("weird_error", Some("AADSTS123: text"));
        assert_eq!(
            e.message,
            "Microsoft Entra ID refused the sign-in (weird_error) (AADSTS123)."
        );
        let e = oauth_error("<script>alert(1)</script>", None);
        assert_eq!(
            e.message,
            "Microsoft Entra ID refused the sign-in (unknown error)."
        );
        assert_eq!(aadsts(Some("no number")), "");
        assert_eq!(aadsts(Some("AADSTS")), "");
    }

    #[test]
    fn the_authorization_address_is_built_from_constants_and_checked() {
        let a = authorize(49152).unwrap();
        assert!(format!("{a:?}").contains("redacted"));
        let url = a.url.clone();
        assert_eq!(url.path(), "/organizations/oauth2/v2.0/authorize");
        let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        let get = |n: &str| pairs.iter().find(|(k, _)| k == n).map(|(_, v)| v.as_str());
        assert_eq!(get("redirect_uri"), Some("http://127.0.0.1:49152"));
        assert_eq!(get("code_challenge_method"), Some("S256"));
        assert_eq!(get("state"), Some(a.state.expose()));
        assert_eq!(get("client_id"), Some(CLIENT_ID));
        assert_ne!(authorize(49152).unwrap().state, a.state);
        // Another port than the listener's, or any change to the address: refused.
        assert_eq!(
            check_authorize_url(&url, 49153).unwrap_err().code,
            ErrorCode::Blocked
        );
        let base = url.as_str().to_string();
        for changed in [
            base.replacen("https://", "http://", 1),
            base.replacen("login.microsoftonline.com", "login.example.test", 1),
            base.replacen("/organizations/", "/common/", 1),
            base.replacen("/authorize?", "/token?", 1),
            base.replacen("response_type=code", "response_type=token", 1),
            base.replacen(
                "code_challenge_method=S256",
                "code_challenge_method=plain",
                1,
            ),
            format!("{base}&prompt=none"),
            format!("{base}&state=AAAAAAAAAAAAAAAAAAAA"),
            format!("{base}#x"),
            base.replacen("https://", "https://user@", 1),
        ] {
            let url = Url::parse(&changed).unwrap();
            assert_eq!(
                check_authorize_url(&url, 49152).unwrap_err().code,
                ErrorCode::Blocked,
                "{changed}"
            );
        }
        let mut missing = url.clone();
        let kept: Vec<(String, String)> = pairs
            .iter()
            .filter(|(k, _)| k != "code_challenge")
            .cloned()
            .collect();
        missing.query_pairs_mut().clear().extend_pairs(kept);
        assert_eq!(
            check_authorize_url(&missing, 49152).unwrap_err().code,
            ErrorCode::Blocked
        );
        // Never fetched: the request allowlist refuses it.
        assert_eq!(
            check_identity_request(&Method::POST, url.as_str())
                .unwrap_err()
                .code,
            ErrorCode::Blocked
        );
    }
}
