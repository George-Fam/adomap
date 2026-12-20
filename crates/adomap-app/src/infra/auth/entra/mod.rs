//! Entra ID sign-in for Azure DevOps Services (security-sensitive): `Authorization: Bearer
//! <access token>`.
//!
//! - Sign-in: the OAuth 2.0 device code flow (`identity`), for `adomap-cli login --entra`.
//!   The user opens the verification URL in any browser and enters the code; adomap polls the
//!   token endpoint in a loop (`identity::device_code_flow`).
//! - Storage: the refresh token in the OS keyring only (`Connection::entra_token_key`, kept by
//!   the caller); the access token in this process's memory only (`ACCESS`), never in a
//!   file, the cache, a trace or the page.
//! - Renewal: before each request when the access token is missing or expires within
//!   `EXPIRY_MARGIN`, and once after the server refused it (401, or Services' 302 with a
//!   challenge), from the refresh token. A rotated refresh token is handed to the caller
//!   (`Authenticator::new_refresh_token`).
//! - The identity platform requests go through `identity`'s own client and allowlist, never
//!   through the Azure DevOps transport.
pub mod identity;

use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use sha2::{Digest, Sha256};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::is_services_host;
use crate::services::ports::{AuthExchange, Authenticator, BoxFuture};

use self::identity::{DeviceCode, Http, Tokens};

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

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// Access tokens of this process, by `Connection::entra_token_key`. Process-wide, so the
/// several authenticators one command or one `adomap-cli` run makes share one token.
fn access_tokens() -> &'static Mutex<HashMap<String, Access>> {
    static ACCESS: OnceLock<Mutex<HashMap<String, Access>>> = OnceLock::new();
    ACCESS.get_or_init(Mutex::default)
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

/// Signs `key` out of this process: its access token is dropped from memory (Forget token,
/// `adomap-cli logout`). The keyring entry is the caller's.
pub fn forget(key: &str) {
    lock(access_tokens()).remove(key);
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

    /// A directory that blocks the device code flow: `adomap-cli`'s advice.
    #[test]
    fn a_blocked_device_code_flow_gets_the_cli_advice() {
        let key = "entra:test-blocked";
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
}
