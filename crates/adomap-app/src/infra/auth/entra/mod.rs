//! Entra ID authentication: refresh tokens are saved in the OS keyring only (on macOS the desktop app also holds them in process memory while it runs), access tokens stay in process memory only, and identity requests never use the Azure DevOps transport.

pub mod browser;
pub mod identity;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use adomap_core::lock_unpoisoned as lock;
use sha2::{Digest, Sha256};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::is_services_host;
use crate::services::ports::{AuthExchange, Authenticator, BoxFuture};

use self::identity::{DeviceCode, Http, Poll, Tokens, SLOW_DOWN_STEP};
use super::SingleHeaderExchange;

pub const DESKTOP_SIGN_IN_PROMPT: &str =
    "Sign in with Microsoft to continue: Settings \u{2192} Sign in with Microsoft.";
pub const DESKTOP_DEVICE_CODE_ADVICE: &str = "Use Sign in with Microsoft in Settings.";
pub const CLI_DEVICE_CODE_ADVICE: &str =
    "Sign in from the adomap desktop app (Sign in with Microsoft), or use a personal access token.";

const EXPIRY_MARGIN: Duration = Duration::from_secs(5 * 60);
const MAX_FINGERPRINTS: usize = 8;

// SHA-256 hash so access tokens can be matched to refresh tokens without retaining them in memory.
type Fingerprint = [u8; 32];

fn fingerprint(secret: &Secret) -> Fingerprint {
    Sha256::digest(secret.expose().as_bytes()).into()
}

struct Access {
    header: Secret,
    expires_at: Instant,
    refresh: Vec<Fingerprint>,
}

struct Pending {
    device: Arc<DeviceCode>,
    expires_at: Instant,
    interval: Duration,
    next_poll: Instant,
}

// Process-wide so multiple authenticators within one command or CLI run share the access token.
fn access_tokens() -> &'static Mutex<HashMap<String, Access>> {
    static ACCESS: OnceLock<Mutex<HashMap<String, Access>>> = OnceLock::new();
    ACCESS.get_or_init(Mutex::default)
}

// One renewal at a time per connection. Its holder keeps `failed` locked during the request to
// Microsoft only, never during a keyring call. A dropped or panicked holder releases it uncounted,
// so the next one renews.
#[derive(Default)]
struct Renewal {
    finished: AtomicU64,
    // How the last one failed, and for which refresh token: another account never gets that answer.
    failed: tokio::sync::Mutex<Option<(Fingerprint, AppError)>>,
}

fn renewal(key: &str) -> Arc<Renewal> {
    static RENEWALS: OnceLock<Mutex<HashMap<String, Arc<Renewal>>>> = OnceLock::new();
    let mut all = lock(RENEWALS.get_or_init(Mutex::default));
    all.entry(key.to_string()).or_default().clone()
}

fn pending_sign_ins() -> &'static Mutex<HashMap<String, Pending>> {
    static PENDING: OnceLock<Mutex<HashMap<String, Pending>>> = OnceLock::new();
    PENDING.get_or_init(Mutex::default)
}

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

fn held(key: &str, refresh_token: &Secret) -> Option<(Secret, Instant)> {
    let fp = fingerprint(refresh_token);
    lock(access_tokens())
        .get(key)
        .filter(|a| a.refresh.contains(&fp))
        .map(|a| (a.header.clone(), a.expires_at))
}

pub fn not_services() -> AppError {
    AppError::new(
        ErrorCode::Blocked,
        "Entra ID sign-in is for Azure DevOps Services over HTTPS only (https://dev.azure.com or https://<organization>.visualstudio.com). Change the server address in Settings, or use a personal access token for this server.",
    )
}

pub fn check_services(server_url: &str) -> Result<(), AppError> {
    if is_services_host(server_url) {
        Ok(())
    } else {
        Err(not_services())
    }
}

/// Clears in-memory tokens and pending sign-ins only; the caller must delete the keyring entry.
pub fn forget(key: &str) {
    lock(access_tokens()).remove(key);
    lock(pending_sign_ins()).remove(key);
}

pub struct EntraAuthenticator {
    key: String,
    http: Http,
    refresh_token: Mutex<Secret>,
    rotated: Mutex<bool>,
}

impl EntraAuthenticator {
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

    // The answer of `renew` when the access token held now will do, else `None`.
    fn without_renewal(&self, rejected: Option<&Secret>, now: Instant) -> Option<bool> {
        let (header, expires_at) = held(&self.key, &self.current_refresh_token())?;
        let fresh = expires_at > now + EXPIRY_MARGIN;
        match rejected {
            None if fresh => Some(false),
            // Another request renewed it since this one was refused.
            Some(r) if fresh && *r != header => Some(true),
            _ => None,
        }
    }

    async fn renew_at(&self, rejected: Option<&Secret>, now: Instant) -> Result<bool, AppError> {
        let renewal = renewal(&self.key);
        let finished = renewal.finished.load(Ordering::SeqCst);
        if let Some(done) = self.without_renewal(rejected, now) {
            return Ok(done);
        }
        let mut failed = renewal.failed.lock().await;
        if let Some(done) = self.without_renewal(rejected, now) {
            return Ok(done);
        }
        let used = self.current_refresh_token();
        // Only for those who waited for it: a later request tries again.
        if renewal.finished.load(Ordering::SeqCst) != finished {
            if let Some((_, e)) = failed.as_ref().filter(|(t, _)| *t == fingerprint(&used)) {
                return Err(e.clone());
            }
        }
        let result = identity::refresh(self.http.clone(), &used).await;
        *failed = result
            .as_ref()
            .err()
            .map(|e| (fingerprint(&used), e.clone()));
        renewal.finished.fetch_add(1, Ordering::SeqCst);
        if let Some(latest) = keep(&self.key, Some(&used), result?, now) {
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
        // Security: access tokens only go to Azure DevOps Services; transport enforces HTTPS
        // via `services_https_only`.
        check_services(&format!("https://{host}/"))?;
        // `renew` runs first, so a token is held unless it could not be had.
        let (header, _) = held(&self.key, &self.current_refresh_token()).ok_or_else(|| {
            AppError::new(
                ErrorCode::Auth,
                "No Entra ID access token is available. Sign in again.",
            )
        })?;
        Ok(Box::new(SingleHeaderExchange::new(header)))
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

async fn on_thread<T, W>(work: W) -> Result<T, AppError>
where
    T: Send + 'static,
    W: FnOnce() -> Result<T, AppError> + Send + 'static,
{
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return Err(AppError::new(
            ErrorCode::Unexpected,
            "Could not start the browser sign-in.",
        ));
    };
    runtime.spawn_blocking(work).await.unwrap_or_else(|_| {
        Err(AppError::new(
            ErrorCode::Unexpected,
            "The browser sign-in stopped unexpectedly.",
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::identity::testing::{error_body, poll_once, token_body, FakeIdentity};
    use super::*;

    fn block<F: std::future::Future>(f: F) -> F::Output {
        tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap()
            .block_on(f)
    }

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
        assert!(!block(auth.renew_at(None, now + Duration::from_secs(60))).unwrap());
        let late = now + Duration::from_secs(3600) - EXPIRY_MARGIN;
        assert!(block(auth.renew_at(None, late)).unwrap());
        assert_eq!(header(&auth), "Bearer synthetic-access-2");
        let requests = fake.requests();
        assert_eq!(requests.len(), 2);
        assert!(requests[0].1.contains("refresh_token=synthetic-refresh-1"));
        assert!(requests[1].1.contains("refresh_token=synthetic-refresh-2"));
        let old = EntraAuthenticator::new(key.into(), Some(&rt), fake.clone()).unwrap();
        assert_eq!(header(&old), "Bearer synthetic-access-2");
        assert!(old.new_refresh_token().is_none());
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
        assert!(block(auth.renew_at(Some(&first), now)).unwrap());
        assert_eq!(fake.requests().len(), 2);
        let second = Secret::new(header(&auth));
        let err = block(auth.renew_at(Some(&second), now)).unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        assert!(err.message.contains("AADSTS700082") && !err.message.contains("synthetic"));
    }

    fn on(fake: &Arc<FakeIdentity>, key: &str, refresh: &str) -> EntraAuthenticator {
        EntraAuthenticator::new(key.into(), Some(&Secret::new(refresh)), fake.clone()).unwrap()
    }

    #[test]
    fn parallel_requests_share_one_renewal() {
        let fake = FakeIdentity::new(&[
            (200, &token_body("synthetic-access-1", None, 3600)),
            (
                200,
                &token_body("synthetic-access-2", Some("synthetic-refresh-2"), 7200),
            ),
        ]);
        let one = on(&fake, "entra:test-shared", "synthetic-refresh-1");
        let other = on(&fake, "entra:test-shared", "synthetic-refresh-1");
        block(one.renew(None)).unwrap();
        let old = Secret::new(header(&one));
        fake.pause(true);
        let expired = Instant::now() + Duration::from_secs(3600);
        let mut first = one.renew(Some(&old));
        let mut same = one.renew(Some(&old));
        let mut refused = other.renew(Some(&old));
        let mut expiring = Box::pin(other.renew_at(None, expired - EXPIRY_MARGIN));
        assert!(poll_once(&mut first).is_pending());
        assert!(poll_once(&mut same).is_pending());
        assert!(poll_once(&mut refused).is_pending());
        assert!(poll_once(&mut expiring).is_pending());
        assert_eq!(fake.requests().len(), 2, "one renewal under way");
        fake.pause(false);
        assert!(block(first).unwrap());
        assert!(block(same).unwrap() && block(refused).unwrap());
        assert!(!block(expiring).unwrap());
        assert_eq!(header(&one), "Bearer synthetic-access-2");
        assert_eq!(header(&other), "Bearer synthetic-access-2");
        assert_eq!(fake.requests().len(), 2);
    }

    #[test]
    fn a_failed_renewal_is_the_answer_for_those_who_waited_and_the_next_one_tries_again() {
        let refused = error_body("invalid_grant", "AADSTS700082");
        let cases = [
            ((400, refused.as_str()), ErrorCode::NoToken),
            ((FakeIdentity::UNREACHABLE, ""), ErrorCode::Network),
        ];
        for (answer, code) in cases {
            let ok = token_body("synthetic-access", None, 3600);
            let fake = FakeIdentity::new(&[answer, (200, &ok)]);
            let key = format!("entra:test-shared-failure-{code:?}");
            let auths = [(); 3].map(|()| on(&fake, &key, "synthetic-refresh"));
            fake.pause(true);
            let mut calls: Vec<_> = auths.iter().map(|a| a.renew(None)).collect();
            assert!(calls.iter_mut().all(|c| poll_once(c).is_pending()));
            fake.pause(false);
            let errors: Vec<_> = calls.into_iter().map(|c| block(c).unwrap_err()).collect();
            assert_eq!(errors[0].code, code);
            assert!(errors.iter().all(|e| *e == errors[0]));
            assert_eq!(fake.requests().len(), 1);
            block(auths[1].renew(None)).unwrap();
            assert_eq!(header(&auths[1]), "Bearer synthetic-access");
        }
    }

    #[test]
    fn a_cancelled_or_panicked_renewal_leaves_the_next_one_free() {
        for panics in [false, true] {
            let ok = token_body("synthetic-access", None, 3600);
            let lost = if panics { FakeIdentity::PANICS } else { 200 };
            let fake = FakeIdentity::new(&[(lost, &ok), (200, &ok)]);
            let key = format!("entra:test-lost-{panics}");
            let auths = [(); 2].map(|()| on(&fake, &key, "synthetic-refresh"));
            fake.pause(true);
            let (mut first, mut second) = (auths[0].renew(None), auths[1].renew(None));
            assert!(poll_once(&mut first).is_pending());
            assert!(poll_once(&mut second).is_pending());
            assert_eq!(fake.requests().len(), 1);
            fake.pause(false);
            if panics {
                let run = std::panic::AssertUnwindSafe(|| poll_once(&mut first));
                assert!(std::panic::catch_unwind(run).is_err());
            }
            drop(first);
            block(second).unwrap();
            assert_eq!(header(&auths[1]), "Bearer synthetic-access");
            assert_eq!(fake.requests().len(), 2);
        }
    }

    #[test]
    fn a_shared_renewal_never_crosses_accounts_or_connections() {
        let refused = error_body("invalid_grant", "AADSTS700082");
        let old = token_body("synthetic-access-old", None, 3600);
        for (n, answer) in [(400, refused.as_str()), (200, old.as_str())]
            .into_iter()
            .enumerate()
        {
            let fake = FakeIdentity::new(&[
                answer,
                (200, &token_body("synthetic-access-elsewhere", None, 3600)),
                (200, &token_body("synthetic-access-new", None, 3600)),
            ]);
            let key = format!("entra:test-accounts-{n}");
            let before = on(&fake, &key, "synthetic-refresh-old");
            let after = on(&fake, &key, "synthetic-refresh-new");
            let elsewhere = on(&fake, &format!("{key}-b"), "synthetic-refresh-old");
            fake.pause(true);
            let mut first = before.renew(None);
            let mut second = after.renew(None);
            assert!(poll_once(&mut first).is_pending());
            forget(&key);
            assert!(poll_once(&mut second).is_pending());
            assert_eq!(fake.requests().len(), 1);
            fake.pause(false);
            block(elsewhere.renew(None)).unwrap();
            assert_eq!(header(&elsewhere), "Bearer synthetic-access-elsewhere");
            assert_eq!(block(first).is_ok(), answer.0 == 200);
            block(second).unwrap();
            assert_eq!(header(&after), "Bearer synthetic-access-new");
            assert!(before.begin("dev.azure.com").is_err());
            assert!(fake.requests()[2].1.contains("synthetic-refresh-new"));
        }
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn requests_on_several_threads_share_one_renewal() {
        const REQUESTS: usize = 16;
        let ok = token_body("synthetic-access", None, 3600);
        let fake = FakeIdentity::new(&[(200, ok.as_str()); REQUESTS]);
        fake.pause(true);
        let started = Arc::new(tokio::sync::Barrier::new(REQUESTS + 1));
        let tasks = [(); REQUESTS].map(|()| {
            let auth = on(&fake, "entra:test-threads", "synthetic-refresh");
            let started = started.clone();
            tokio::spawn(async move {
                started.wait().await;
                auth.renew(None).await.unwrap();
                header(&auth)
            })
        });
        started.wait().await;
        fake.pause(false);
        for task in tasks {
            assert_eq!(task.await.unwrap(), "Bearer synthetic-access");
        }
        assert_eq!(fake.requests().len(), 1);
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
        let browser = step(0).unwrap_err();
        assert_eq!(browser.code, ErrorCode::NoToken);
        assert_eq!(browser.message, DESKTOP_SIGN_IN_PROMPT);
        assert!(fake.requests().is_empty());
        let first = step_or_start(0, true).unwrap_err();
        assert_eq!(first.code, ErrorCode::NoToken);
        assert!(first.message.contains("https://microsoft.com/devicelogin"));
        assert!(first.message.contains("ABCD1234"));
        assert!(!first.message.contains("synthetic-device"));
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
        assert_eq!(step(61, false).unwrap_err().message, DESKTOP_SIGN_IN_PROMPT);
        assert!(step(61, true).unwrap_err().message.contains("CODE0002"));
        let declined = step(70, false).unwrap_err();
        assert_eq!(declined.code, ErrorCode::Auth);
        assert!(lock(pending_sign_ins()).get(key).is_none());
    }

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
