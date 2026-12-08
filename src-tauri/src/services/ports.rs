//! What the use cases need from the outside world, as traits (fakes replace them in tests).
use std::future::Future;

use crate::domain::cache::Cache;
use crate::domain::error::AppError;
use crate::domain::profile::{Detection, Profile};
use crate::domain::secret::Secret;
use crate::domain::settings::Settings;
use crate::domain::work_item::Snapshot;

/// Where work items come from. Renders from the saved profile only, never re-detects.
pub trait WorkItemSource {
    /// Items matching the profile (levels, hidden types, WIQL filter), their parent and
    /// dependency links, and the project's iterations.
    fn fetch_all(
        &self,
        settings: &Settings,
        profile: &Profile,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<Snapshot, AppError>> + Send;
}

/// Builds a profile from what the server says about its process (on demand only).
pub trait ProcessSource {
    /// Fallback chain: backlog configuration, type categories, levels inferred from parent
    /// links, then the closest of `presets`. Each fallback and each mismatch is reported in
    /// `Detection::notes`.
    fn detect(
        &self,
        settings: &Settings,
        auth: &dyn Authenticator,
        presets: &[Profile],
    ) -> impl Future<Output = Result<Detection, AppError>> + Send;
}

/// Produces the `Authorization` header values for one server.
///
/// PAT: one step, `Basic base64(":" + token)`, sent pre-emptively.
/// Negotiate/NTLM: several steps; each `WWW-Authenticate` challenge from a 401 is fed back.
pub trait Authenticator: Send + Sync {
    /// Starts a handshake for `host` (Kerberos uses it for the SPN `HTTP/host`).
    fn begin(&self, host: &str) -> Result<Box<dyn AuthExchange>, AppError>;
}

/// One handshake. Not reused across connections.
pub trait AuthExchange: Send {
    /// First call with `None` (pre-emptive header, if any), then once per 401 with all its
    /// `WWW-Authenticate` values joined with `, `, so the scheme is chosen from everything the
    /// server offers. `Ok(None)`: nothing to send.
    fn next(&mut self, challenge: Option<&str>) -> Result<Option<Secret>, AppError>;

    /// DER of the server's TLS leaf certificate, given once per handshake before the first
    /// challenge is answered (never on plain HTTP). Negotiate derives the TLS channel binding
    /// from it (RFC 5929 `tls-server-end-point`). Default: ignored.
    fn set_server_certificate(&mut self, _der: &[u8]) {}

    /// The `WWW-Authenticate` values of the final 2xx response, before its body is accepted.
    /// Negotiate verifies the server's mutual-auth token here; an error rejects the response.
    /// Default: accepts.
    fn finish(&mut self, _challenges: &[String]) -> Result<(), AppError> {
        Ok(())
    }
}

/// Picks the `Authenticator` for the settings' `auth` kind.
pub trait AuthFactory {
    /// `token` is the stored PAT; `None` for Windows integrated authentication.
    fn authenticator(
        &self,
        settings: &Settings,
        token: Option<Secret>,
    ) -> Result<Box<dyn Authenticator>, AppError>;
}

/// Where the token is kept, one entry per server.
pub trait SecretStore {
    fn get(&self, server: &str) -> Result<Option<Secret>, AppError>;
    fn set(&self, server: &str, token: &str) -> Result<(), AppError>;
    fn delete(&self, server: &str) -> Result<(), AppError>;
}

pub trait SettingsStore {
    /// `None` on first launch.
    fn load(&self) -> Option<Settings>;
    fn save(&self, settings: &Settings) -> Result<(), AppError>;
}

pub trait ProfileStore {
    /// `None` until a profile was saved once.
    fn load(&self) -> Option<Profile>;
    fn save(&self, profile: &Profile) -> Result<(), AppError>;
}

/// Built-in presets (Agile, Scrum, CMMI, Basic), the last fallback.
pub trait PresetCatalog {
    fn presets(&self) -> Vec<Profile>;
}

pub trait CacheStore {
    fn load(&self) -> Option<Cache>;
    fn save(&self, cache: &Cache) -> Result<(), AppError>;
    fn clear(&self);
}
