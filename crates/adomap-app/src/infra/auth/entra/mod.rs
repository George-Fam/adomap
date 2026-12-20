//! Entra ID sign-in for Azure DevOps Services (security-sensitive): `Authorization: Bearer
//! <access token>`.
//!
//! - Sign-in, desktop app: in the system browser (`browser_sign_in`): authorization code with
//!   PKCE, the code received by a loopback listener (`browser`). Its fallback, and the only
//!   way for `adomap-cli login --entra`: the OAuth 2.0 device code flow (`identity`). The user
//!   opens the verification URL in any browser and enters the code; adomap polls the token
//!   endpoint. `adomap-cli` polls in a loop (`identity::device_code_flow`); the desktop app
//!   starts it only when the user asks for a code, then polls once per user action
//!   (`sign_in_step`). Otherwise a desktop request without a sign-in asks for the browser one
//!   (`DESKTOP_SIGN_IN_PROMPT`).
//! - Storage: the refresh token in the OS keyring only (`Connection::entra_token_key`, kept by
//!   the caller); the access token in this process's memory only (`ACCESS`), never in a
//!   file, the cache, a trace or the page.
//! - Renewal: before each request when the access token is missing or expires within
//!   `EXPIRY_MARGIN`, and once after the server refused it (401, or Services' 302 with a
//!   challenge), from the refresh token. A rotated refresh token is handed to the caller
//!   (`Authenticator::new_refresh_token`).
//! - The identity platform requests go through `identity`'s own client and allowlist, never
//!   through the Azure DevOps transport.
pub mod browser;
pub mod identity;

use std::collections::HashMap;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::task::{Context, Poll as TaskPoll, Waker};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::is_services_host;
use crate::services::ports::{AuthExchange, Authenticator, BoxFuture};

use self::identity::{DeviceCode, Http, Poll, Tokens, SLOW_DOWN_STEP};

/// The desktop app's answer to a request with no sign-in and no device code sign-in asked for.
pub const DESKTOP_SIGN_IN_PROMPT: &str =
    "Sign in with Microsoft to continue: Settings \u{2192} Sign in with Microsoft.";
/// The desktop app's advice when the directory blocks the device code flow.
pub const DESKTOP_DEVICE_CODE_ADVICE: &str = "Use Sign in with Microsoft in Settings.";
/// `adomap-cli`'s advice when the directory blocks the device code flow.
pub const CLI_DEVICE_CODE_ADVICE: &str =
    "Sign in from the adomap desktop app (Sign in with Microsoft), or use a personal access token.";

/// An access token is renewed when it expires within this.
const EXPIRY_MARGIN: Duration = Duration::from_secs(5 * 60);
/// Refresh tokens remembered per access token (the stored one and those rotated since).
const MAX_FINGERPRINTS: usize = 8;

/// A refresh token's SHA-256: which refresh tokens an access token belongs to, without
/// keeping them.
type Fingerprint = [u8; 32];

fn fingerprint(secret: &Secret) -> Fingerprint {
    Sha256::digest(secret.expose().as_bytes()).into()
}

/// An access token in memory, for one connection.
struct Access {
    header: Secret,
    expires_at: Instant,
    /// The refresh tokens it was obtained with or alongside (old and rotated).
    refresh: Vec<Fingerprint>,
}

/// A device code sign-in in progress, for one connection (desktop: one poll per action).
struct Pending {
    device: Arc<DeviceCode>,
    expires_at: Instant,
    interval: Duration,
    next_poll: Instant,
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Access tokens of this process, by `Connection::entra_token_key`. Process-wide, so the
/// several authenticators one command or one `adomap-cli` run makes share one token.
fn access_tokens() -> &'static Mutex<HashMap<String, Access>> {
    static ACCESS: OnceLock<Mutex<HashMap<String, Access>>> = OnceLock::new();
    ACCESS.get_or_init(Mutex::default)
}

/// Device code sign-ins in progress, by `Connection::entra_token_key`.
fn pending_sign_ins() -> &'static Mutex<HashMap<String, Pending>> {
    static PENDING: OnceLock<Mutex<HashMap<String, Pending>>> = OnceLock::new();
    PENDING.get_or_init(Mutex::default)
}

/// Keeps `tokens`, got with `used` (the refresh token sent, `None` after a device code
/// sign-in), for `key`. Returns the refresh token to keep from now on.
fn keep(key: &str, used: Option<&Secret>, tokens: Tokens, now: Instant) -> Option<Secret> {
    let latest = tokens.refresh.or_else(|| used.cloned());
    let mut all = lock(access_tokens());
    // The refresh tokens the replaced access token belonged to still lead to the new one.
    let mut refresh: Vec<Fingerprint> = match (all.get(key), used) {
        (Some(old), Some(used)) if old.refresh.contains(&fingerprint(used)) => old.refresh.clone(),
        _ => Vec::new(),
    };
    for fp in used.iter().copied().chain(latest.as_ref()).map(fingerprint) {
        if !refresh.contains(&fp) {
            refresh.push(fp);
        }
    }
    // A long session rotates many times: the oldest are dropped.
    let excess = refresh.len().saturating_sub(MAX_FINGERPRINTS);
    refresh.drain(..excess);
    all.insert(
        key.to_string(),
        Access {
            header: Secret::new(format!("Bearer {}", tokens.access.expose())),
            expires_at: now + tokens.lifetime,
            refresh,
        },
    );
    latest
}

/// The `Authorization` value held for `key` and `refresh_token`, with its expiry.
fn held(key: &str, refresh_token: &Secret) -> Option<(Secret, Instant)> {
    let fp = fingerprint(refresh_token);
    lock(access_tokens())
        .get(key)
        .filter(|a| a.refresh.contains(&fp))
        .map(|a| (a.header.clone(), a.expires_at))
}

/// The error for an Entra ID connection that is not Azure DevOps Services over HTTPS: the
/// access token is never sent there.
pub fn not_services() -> AppError {
    AppError::new(
        ErrorCode::Blocked,
        "Entra ID sign-in is for Azure DevOps Services over HTTPS only (https://dev.azure.com or https://<organization>.visualstudio.com). Change the server address in Settings, or use a personal access token for this server.",
    )
}

/// Fails closed unless `server_url` is Azure DevOps Services over HTTPS (`is_services_host`).
pub fn check_services(server_url: &str) -> Result<(), AppError> {
    if is_services_host(server_url) {
        Ok(())
    } else {
        Err(not_services())
    }
}

/// Signs `key` out of this process: its access token and any sign-in in progress are
/// dropped from memory (Forget token, `adomap-cli logout`). The keyring entry is the caller's.
pub fn forget(key: &str) {
    lock(access_tokens()).remove(key);
    lock(pending_sign_ins()).remove(key);
}

/// Bearer authentication with an Entra ID access token, renewed from the refresh token.
pub struct EntraAuthenticator {
    key: String,
    http: Http,
    /// The refresh token: the stored one, then the latest rotated one.
    refresh_token: Mutex<Secret>,
    rotated: Mutex<bool>,
}

impl EntraAuthenticator {
    /// `key`: the connection's `entra_token_key`. Fails with `NoToken` without a refresh token.
    pub fn new(key: String, refresh_token: Option<&Secret>, http: Http) -> Result<Self, AppError> {
        let Some(token) = refresh_token.filter(|t| !t.expose().trim().is_empty()) else {
            return Err(AppError::new(
                ErrorCode::NoToken,
                "No Entra ID sign-in is saved for this connection.",
            ));
        };
        Ok(EntraAuthenticator {
            key,
            http,
            refresh_token: Mutex::new(token.clone()),
            rotated: Mutex::new(false),
        })
    }

    fn current_refresh_token(&self) -> Secret {
        lock(&self.refresh_token).clone()
    }

    async fn renew_at(&self, rejected: Option<&Secret>, now: Instant) -> Result<bool, AppError> {
        let used = self.current_refresh_token();
        if let Some((header, expires_at)) = held(&self.key, &used) {
            let fresh = expires_at > now + EXPIRY_MARGIN;
            match rejected {
                None if fresh => return Ok(false),
                // Another request renewed it since this one was refused.
                Some(r) if fresh && *r != header => return Ok(true),
                _ => {}
            }
        }
        let tokens = identity::refresh(self.http.clone(), &used).await?;
        if let Some(latest) = keep(&self.key, Some(&used), tokens, now) {
            if latest != used {
                *lock(&self.refresh_token) = latest;
                *lock(&self.rotated) = true;
            }
        }
        Ok(true)
    }
}

impl Authenticator for EntraAuthenticator {
    fn begin(&self, host: &str) -> Result<Box<dyn AuthExchange>, AppError> {
        // The access token goes to Azure DevOps Services only, whatever the settings say. The
        // transport admits HTTPS only for this authenticator (`services_https_only`, checked
        // by `HttpTransport::new` whatever the connection's kind).
        check_services(&format!("https://{host}/"))?;
        // `renew` runs first, so a token is held unless it could not be had.
        let (header, _) = held(&self.key, &self.current_refresh_token()).ok_or_else(|| {
            AppError::new(
                ErrorCode::Auth,
                "No Entra ID access token is available. Sign in again.",
            )
        })?;
        Ok(Box::new(BearerExchange {
            header: Some(header),
        }))
    }

    fn renew<'a>(&'a self, rejected: Option<&'a Secret>) -> BoxFuture<'a, Result<bool, AppError>> {
        Box::pin(self.renew_at(rejected, Instant::now()))
    }

    fn new_refresh_token(&self) -> Option<Secret> {
        lock(&self.rotated).then(|| self.current_refresh_token())
    }

    fn services_https_only(&self) -> bool {
        true
    }
}

/// Gives the header once. A challenge after it means the token was refused: the transport
/// renews it (`Authenticator::renew`) and starts again.
struct BearerExchange {
    header: Option<Secret>,
}

impl AuthExchange for BearerExchange {
    fn next(&mut self, _challenge: Option<&str>) -> Result<Option<Secret>, AppError> {
        Ok(self.header.take())
    }
}

/// The `NoToken` error that asks the user to sign in with `device`.
fn sign_in_prompt(device: &DeviceCode, again: bool) -> AppError {
    let next = if again {
        "The sign-in is not finished yet: finish it in the browser, then select Refresh again."
    } else {
        "Then select Refresh again."
    };
    AppError::new(
        ErrorCode::NoToken,
        format!("{} {next}", device.instruction()),
    )
}

/// One step of a device code sign-in for `key`, driven by the user's actions (the desktop
/// app). With none in progress (or an expired one), `start` (the user asked for a code) starts
/// one and returns a `NoToken` error with the URL and code; without `start`, a `NoToken` error
/// that asks for the browser sign-in (`DESKTOP_SIGN_IN_PROMPT`), and no request. Each later
/// call polls once (not before the interval) and returns the refresh token once the user
/// signed in. The access token is kept in memory.
pub async fn sign_in_step(http: Http, key: &str, start: bool) -> Result<Secret, AppError> {
    sign_in_step_at(http, key, start, Instant::now()).await
}

async fn sign_in_step_at(
    http: Http,
    key: &str,
    start: bool,
    now: Instant,
) -> Result<Secret, AppError> {
    sign_in_step_inner(http, key, start, now)
        .await
        .map_err(|e| identity::device_code_blocked(e, DESKTOP_DEVICE_CODE_ADVICE))
}

async fn sign_in_step_inner(
    http: Http,
    key: &str,
    start: bool,
    now: Instant,
) -> Result<Secret, AppError> {
    let pending = lock(pending_sign_ins())
        .get(key)
        .filter(|p| p.expires_at > now)
        .map(|p| (p.device.clone(), p.next_poll, p.interval));
    let Some((device, next_poll, interval)) = pending else {
        if !start {
            return Err(AppError::new(ErrorCode::NoToken, DESKTOP_SIGN_IN_PROMPT));
        }
        let device = Arc::new(identity::start_device_code(http.clone()).await?);
        let prompt = sign_in_prompt(&device, false);
        lock(pending_sign_ins()).insert(
            key.to_string(),
            Pending {
                expires_at: now + device.lifetime,
                interval: device.interval,
                next_poll: now + device.interval,
                device,
            },
        );
        return Err(prompt);
    };
    // Polling before the interval would earn a `slow_down`.
    if now < next_poll {
        return Err(sign_in_prompt(&device, true));
    }
    let result = identity::poll_device_code(http, &device).await;
    let mut pending = lock(pending_sign_ins());
    match result {
        Ok(Poll::Done(tokens)) => {
            pending.remove(key);
            drop(pending);
            keep(key, None, tokens, now).ok_or_else(no_refresh_token)
        }
        Ok(poll) => {
            let interval = match poll {
                Poll::SlowDown => interval + SLOW_DOWN_STEP,
                _ => interval,
            };
            if let Some(p) = pending.get_mut(key) {
                p.interval = interval;
                p.next_poll = now + interval;
            }
            Err(sign_in_prompt(&device, true))
        }
        Err(e) => {
            pending.remove(key);
            Err(e)
        }
    }
}

fn no_refresh_token() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "Microsoft Entra ID signed you in but gave no refresh token, so the sign-in cannot be kept.",
    )
}

/// The whole device code sign-in for `key` (`adomap-cli login --entra`): `prompt` shows the
/// URL and code, `sleep` waits between polls. Returns the refresh token to store; the access
/// token is kept in memory for this process.
pub async fn device_code_sign_in<S, F>(
    http: Http,
    key: &str,
    prompt: impl FnOnce(&DeviceCode),
    sleep: S,
) -> Result<Secret, AppError>
where
    S: Fn(Duration) -> F,
    F: std::future::Future<Output = ()>,
{
    let tokens = identity::device_code_flow(http, prompt, sleep)
        .await
        .map_err(|e| identity::device_code_blocked(e, CLI_DEVICE_CODE_ADVICE))?;
    keep(key, None, tokens, Instant::now()).ok_or_else(no_refresh_token)
}

/// The browser sign-in for `key` (the desktop app): the authorization address, checked, is
/// handed to `open` (the system browser); the code comes back to a loopback listener within
/// `browser::SIGN_IN_TIMEOUT` and is exchanged with the PKCE verifier. Returns the refresh
/// token to store; the access token is kept in memory.
pub async fn browser_sign_in<O>(http: Http, key: &str, open: O) -> Result<Secret, AppError>
where
    O: FnOnce(&str) -> Result<(), AppError>,
{
    let (listener, port) = browser::listen()?;
    let authorization = identity::authorize(port)?;
    let deadline = Instant::now() + browser::SIGN_IN_TIMEOUT;
    open(authorization.url.as_str())?;
    let state = authorization.state.clone();
    let code = on_thread(move || browser::wait_for_code(&listener, port, &state, deadline)).await?;
    let tokens = identity::exchange_code(http, code, authorization.verifier, port).await?;
    keep(key, None, tokens, Instant::now()).ok_or_else(no_refresh_token)
}

/// What a thread of `on_thread` hands back, and who waits for it.
struct Handoff<T> {
    value: Option<T>,
    waker: Option<Waker>,
}

/// Runs blocking `work` on a thread of its own; the future resolves with its result (an
/// error if it panicked), without blocking the async runtime.
fn on_thread<T, W>(work: W) -> impl Future<Output = Result<T, AppError>>
where
    T: Send + 'static,
    W: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    let shared = Arc::new(Mutex::new(Handoff {
        value: None,
        waker: None,
    }));
    let theirs = shared.clone();
    let spawned = std::thread::Builder::new()
        .name("adomap-entra-sign-in".into())
        .spawn(move || {
            let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work))
                .unwrap_or_else(|_| {
                    Err(AppError::new(
                        ErrorCode::Unexpected,
                        "The browser sign-in stopped unexpectedly.",
                    ))
                });
            let mut handoff = lock(&theirs);
            handoff.value = Some(result);
            if let Some(waker) = handoff.waker.take() {
                waker.wake();
            }
        });
    if spawned.is_err() {
        lock(&shared).value = Some(Err(AppError::new(
            ErrorCode::Unexpected,
            "Could not start the browser sign-in.",
        )));
    }
    OnThread(shared)
}

struct OnThread<T>(Arc<Mutex<Handoff<Result<T, AppError>>>>);

impl<T> Future for OnThread<T> {
    type Output = Result<T, AppError>;

    fn poll(self: Pin<&mut Self>, cx: &mut Context<'_>) -> TaskPoll<Self::Output> {
        let mut handoff = lock(&self.0);
        match handoff.value.take() {
            Some(result) => TaskPoll::Ready(result),
            None => {
                handoff.waker = Some(cx.waker().clone());
                TaskPoll::Pending
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::identity::testing::{error_body, token_body, FakeIdentity};
    use super::*;

    fn block<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(f)
    }

    /// The `Authorization` value of a new handshake.
    fn header(auth: &EntraAuthenticator) -> String {
        auth.begin("dev.azure.com")
            .unwrap()
            .next(None)
            .unwrap()
            .unwrap()
            .expose()
            .to_string()
    }

    #[test]
    fn needs_a_refresh_token() {
        let fake = FakeIdentity::new(&[]);
        let err = EntraAuthenticator::new("entra:test-none".into(), None, fake.clone())
            .err()
            .unwrap();
        assert_eq!(err.code, ErrorCode::NoToken);
        let blank = Secret::new(" ");
        assert!(EntraAuthenticator::new("entra:test-none".into(), Some(&blank), fake).is_err());
    }

    #[test]
    fn renews_when_missing_or_expiring_and_keeps_the_rotated_refresh_token() {
        let fake = FakeIdentity::new(&[
            (
                200,
                &token_body("synthetic-access-1", Some("synthetic-refresh-2"), 3600),
            ),
            (200, &token_body("synthetic-access-2", None, 3600)),
        ]);
        let key = "entra:test-renew";
        let rt = Secret::new("synthetic-refresh-1");
        let auth = EntraAuthenticator::new(key.into(), Some(&rt), fake.clone()).unwrap();
        assert_eq!(
            auth.begin("dev.azure.com").err().unwrap().code,
            ErrorCode::Auth
        );
        let now = Instant::now();
        assert!(block(auth.renew_at(None, now)).unwrap());
        assert_eq!(header(&auth), "Bearer synthetic-access-1");
        assert_eq!(
            auth.new_refresh_token().unwrap().expose(),
            "synthetic-refresh-2"
        );
        // Fresh: nothing to do.
        assert!(!block(auth.renew_at(None, now + Duration::from_secs(60))).unwrap());
        // Within the margin of its expiry: renewed with the rotated refresh token.
        let late = now + Duration::from_secs(3600) - EXPIRY_MARGIN;
        assert!(block(auth.renew_at(None, late)).unwrap());
        assert_eq!(header(&auth), "Bearer synthetic-access-2");
        let requests = fake.requests();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].1.contains("refresh_token=synthetic-refresh-1"));
        assert!(requests[1].1.contains("refresh_token=synthetic-refresh-2"));
        // An authenticator made later with either refresh token shares the access token.
        let old = EntraAuthenticator::new(key.into(), Some(&rt), fake.clone()).unwrap();
        assert_eq!(header(&old), "Bearer synthetic-access-2");
        assert!(old.new_refresh_token().is_none());
        // Held, yet never handed to a host that is not Azure DevOps Services.
        assert!(auth.begin("example-org.visualstudio.com").is_ok());
        for host in [
            "127.0.0.1",
            "tfs.example.com",
            "dev.azure.com.example.com",
            "",
        ] {
            assert_eq!(
                auth.begin(host).err().unwrap().code,
                ErrorCode::Blocked,
                "{host}"
            );
        }
        // Signed out: the access token is gone from memory.
        forget(key);
        assert_eq!(
            auth.begin("dev.azure.com").err().unwrap().code,
            ErrorCode::Auth
        );
    }

    #[test]
    fn a_refused_token_is_renewed_once_and_a_renewed_one_is_not_renewed_again() {
        let fake = FakeIdentity::new(&[
            (200, &token_body("synthetic-access-1", None, 3600)),
            (200, &token_body("synthetic-access-2", None, 3600)),
            (400, &error_body("invalid_grant", "AADSTS700082")),
        ]);
        let rt = Secret::new("synthetic-refresh-r");
        let auth =
            EntraAuthenticator::new("entra:test-refused".into(), Some(&rt), fake.clone()).unwrap();
        let now = Instant::now();
        block(auth.renew_at(None, now)).unwrap();
        let first = Secret::new(header(&auth));
        assert!(block(auth.renew_at(Some(&first), now)).unwrap());
        assert_eq!(header(&auth), "Bearer synthetic-access-2");
        // A request refused with the old token while another renewed: no new refresh.
        assert!(block(auth.renew_at(Some(&first), now)).unwrap());
        assert_eq!(fake.requests().len(), 2);
        // Refused again with the new one: the refresh token is no longer valid.
        let second = Secret::new(header(&auth));
        let err = block(auth.renew_at(Some(&second), now)).unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        assert!(err.message.contains("AADSTS700082") && !err.message.contains("synthetic"));
    }

    #[test]
    fn sign_in_step_asks_for_the_browser_or_prompts_then_polls_until_signed_in() {
        let start = r#"{"user_code":"ABCD1234","device_code":"synthetic-device","verification_uri":"https://microsoft.com/devicelogin","expires_in":900,"interval":5}"#;
        let fake = FakeIdentity::new(&[
            (200, start),
            (400, &error_body("authorization_pending", "AADSTS70016")),
            (400, &error_body("slow_down", "AADSTS70016")),
            (
                200,
                &token_body("synthetic-access", Some("synthetic-refresh"), 3600),
            ),
        ]);
        let key = "entra:test-step";
        let t0 = Instant::now();
        let step_or_start = |at: u64, start: bool| {
            block(sign_in_step_at(
                fake.clone(),
                key,
                start,
                t0 + Duration::from_secs(at),
            ))
        };
        let step = |at: u64| step_or_start(at, false);
        // Not asked for a code: the browser sign-in, and no request.
        let browser = step(0).unwrap_err();
        assert_eq!(browser.code, ErrorCode::NoToken);
        assert_eq!(browser.message, DESKTOP_SIGN_IN_PROMPT);
        assert!(fake.requests().is_empty());
        let first = step_or_start(0, true).unwrap_err();
        assert_eq!(first.code, ErrorCode::NoToken);
        assert!(first.message.contains("https://microsoft.com/devicelogin"));
        assert!(first.message.contains("ABCD1234"));
        assert!(!first.message.contains("synthetic-device"));
        // Too early: no request.
        assert!(step(1).unwrap_err().message.contains("not finished"));
        assert_eq!(fake.requests().len(), 1);
        assert!(step(5).unwrap_err().message.contains("ABCD1234")); // pending
        assert_eq!(fake.requests().len(), 2);
        step(10).unwrap_err(); // slow_down: next poll in 10 s
        step(15).unwrap_err(); // too early
        assert_eq!(fake.requests().len(), 3);
        let rt = step(20).unwrap();
        assert_eq!(rt.expose(), "synthetic-refresh");
        let auth = EntraAuthenticator::new(key.into(), Some(&rt), fake.clone()).unwrap();
        assert_eq!(header(&auth), "Bearer synthetic-access");
        assert!(lock(pending_sign_ins()).get(key).is_none());
    }

    #[test]
    fn sign_in_step_starts_again_after_expiry_and_stops_when_declined() {
        let start = r#"{"user_code":"CODE0001","device_code":"d1","verification_uri":"https://microsoft.com/devicelogin","expires_in":60,"interval":5}"#;
        let again = r#"{"user_code":"CODE0002","device_code":"d2","verification_uri":"https://microsoft.com/devicelogin","expires_in":900,"interval":5}"#;
        let fake = FakeIdentity::new(&[
            (200, start),
            (200, again),
            (400, &error_body("authorization_declined", "AADSTS70000")),
        ]);
        let key = "entra:test-expiry";
        let t0 = Instant::now();
        let step = |at: u64, start: bool| {
            block(sign_in_step_at(
                fake.clone(),
                key,
                start,
                t0 + Duration::from_secs(at),
            ))
        };
        assert!(step(0, true).unwrap_err().message.contains("CODE0001"));
        // Expired: a new code only when asked for one.
        assert_eq!(step(61, false).unwrap_err().message, DESKTOP_SIGN_IN_PROMPT);
        assert!(step(61, true).unwrap_err().message.contains("CODE0002"));
        let declined = step(70, false).unwrap_err();
        assert_eq!(declined.code, ErrorCode::Auth);
        assert!(lock(pending_sign_ins()).get(key).is_none());
    }

    /// A directory that blocks the device code flow: each host's advice, and the desktop app
    /// keeps no pending sign-in.
    #[test]
    fn a_blocked_device_code_flow_gets_each_hosts_advice() {
        let fake = FakeIdentity::new(&[(400, &error_body("invalid_request", "AADSTS530035"))]);
        let key = "entra:test-blocked";
        let desktop = block(sign_in_step_at(fake, key, true, Instant::now())).unwrap_err();
        assert_eq!(desktop.code, ErrorCode::Auth);
        assert_eq!(
            desktop.message,
            "Your directory blocks device code sign-in. Use Sign in with Microsoft in Settings."
        );
        assert!(lock(pending_sign_ins()).get(key).is_none());
        let start = r#"{"user_code":"CODE0003","device_code":"d3","verification_uri":"https://microsoft.com/devicelogin","expires_in":900,"interval":5}"#;
        let fake = FakeIdentity::new(&[
            (200, start),
            (400, &error_body("invalid_request", "AADSTS53003")),
        ]);
        let cli = block(device_code_sign_in(fake, key, |_| {}, |_| async {})).unwrap_err();
        assert_eq!(
            cli.message,
            "Your directory blocks device code sign-in. Sign in from the adomap desktop app (Sign in with Microsoft), or use a personal access token."
        );
    }

    /// The browser sign-in: the address opened is the checked authorization request; the
    /// redirect with its `state` gives the code, exchanged with the PKCE verifier for tokens.
    #[test]
    fn browser_sign_in_opens_the_checked_address_and_exchanges_the_code_with_pkce() {
        use std::io::{Read, Write};
        let fake = FakeIdentity::new(&[(
            200,
            &token_body("synthetic-access-b", Some("synthetic-refresh-b"), 3600),
        )]);
        let key = "entra:test-browser";
        let opened = Arc::new(Mutex::new(String::new()));
        let seen = opened.clone();
        let rt = block(browser_sign_in(fake.clone(), key, move |url| {
            *seen.lock().unwrap() = url.to_string();
            let url = oauth2::url::Url::parse(url).unwrap();
            let param = |name: &str| {
                url.query_pairs()
                    .find(|(n, _)| n == name)
                    .map(|(_, v)| v.into_owned())
                    .unwrap()
            };
            let (state, redirect) = (param("state"), param("redirect_uri"));
            let port: u16 = redirect.rsplit(':').next().unwrap().parse().unwrap();
            // The browser, after the user signed in.
            std::thread::spawn(move || {
                let mut stream = std::net::TcpStream::connect(("127.0.0.1", port)).unwrap();
                write!(
                    stream,
                    "GET /?code=synthetic0code&state={state} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n\r\n"
                )
                .unwrap();
                let mut reply = String::new();
                let _ = stream.read_to_string(&mut reply);
                assert!(reply.starts_with("HTTP/1.1 200"), "{reply}");
            });
            Ok(())
        }))
        .unwrap();
        assert_eq!(rt.expose(), "synthetic-refresh-b");
        let opened = opened.lock().unwrap().clone();
        assert!(opened
            .starts_with("https://login.microsoftonline.com/organizations/oauth2/v2.0/authorize?"));
        let requests = fake.requests();
        assert_eq!(requests.len(), 1);
        let (url, body) = &requests[0];
        assert_eq!(url, &identity::endpoint_url(identity::TENANT, "token"));
        assert!(body.contains("grant_type=authorization_code"));
        assert!(body.contains("code=synthetic0code"));
        assert!(body.contains("code_verifier="));
        assert!(body.contains("redirect_uri=http%3A%2F%2F127.0.0.1%3A"));
        // The verifier matches the challenge sent to the browser (S256).
        let verifier = body
            .split('&')
            .find_map(|p| p.strip_prefix("code_verifier="))
            .unwrap();
        let challenge = oauth2::url::Url::parse(&opened)
            .unwrap()
            .query_pairs()
            .find(|(n, _)| n == "code_challenge")
            .map(|(_, v)| v.into_owned())
            .unwrap();
        use base64::Engine;
        let expected = base64::engine::general_purpose::URL_SAFE_NO_PAD
            .encode(Sha256::digest(verifier.as_bytes()));
        assert_eq!(challenge, expected);
        let auth = EntraAuthenticator::new(key.into(), Some(&rt), fake).unwrap();
        assert_eq!(header(&auth), "Bearer synthetic-access-b");
    }

    #[test]
    fn browser_sign_in_stops_when_the_browser_cannot_be_opened() {
        let fake = FakeIdentity::new(&[]);
        let err = block(browser_sign_in(fake.clone(), "entra:test-noopen", |_| {
            Err(AppError::new(
                ErrorCode::Unexpected,
                "Could not open the browser.",
            ))
        }))
        .unwrap_err();
        assert_eq!(err.code, ErrorCode::Unexpected);
        assert!(fake.requests().is_empty());
    }
}
