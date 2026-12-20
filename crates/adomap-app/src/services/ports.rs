//! What the use cases need from the outside world, as traits (fakes replace them in tests).
use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;

use crate::domain::cache::Cache;
use crate::domain::dto::{ProjectInfo, TeamInfo};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::history::{HistoryRequest, HistoryResult};
use crate::domain::profile::{Detection, Profile};
use crate::domain::secret::Secret;
use crate::domain::settings::{Connection, ProjectOverlay, Settings, Target};
use crate::domain::work_item::Snapshot;

/// Where work items come from. Renders from the saved profile only, never re-detects.
pub trait WorkItemSource {
    /// Items of `target`'s project matching the profile and the overlay (levels, hidden types
    /// and states of both, area path, WIQL filter), their parent and dependency links, and the
    /// project's iterations.
    fn fetch_all(
        &self,
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<Snapshot, AppError>> + Send;
}

/// Where history snapshots come from (pace charts). Same scope as `WorkItemSource::fetch_all`.
pub trait HistorySource {
    /// The items `fetch_all` would select at each instant of `request` that is not in the
    /// future, with their values then (`adomap_core::azure_devops::history::fetch_history`).
    /// Fetches every instant it is given: the caller keeps the past ones (`HistoryCache`)
    /// and asks only for the others.
    fn fetch_history(
        &self,
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        request: &HistoryRequest,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<HistoryResult, AppError>> + Send;
}

/// Builds a profile from what the server says about a project's process (on demand only).
pub trait ProcessSource {
    /// Fallback chain: backlog configuration (of `target.team`, else the project's default
    /// team), type categories, levels inferred from parent links, then the closest of
    /// `presets`. Each fallback and each mismatch is reported in `Detection::notes`.
    fn detect(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
        presets: &[Profile],
    ) -> impl Future<Output = Result<Detection, AppError>> + Send;

    /// The reference names of `target`'s project fields: one `GET wit/fields`. Asked on load
    /// only while a saved profile has a new optional field unset
    /// (`profile_rules::needs_new_fields`).
    fn field_names(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<BTreeSet<String>, AppError>> + Send;
}

/// The projects of a collection.
pub trait ProjectSource {
    /// Every project of the connection's collection, with its process when the server says.
    /// `GET` only.
    fn list_projects(
        &self,
        connection: &Connection,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<Vec<ProjectInfo>, AppError>> + Send;

    /// One project of the connection's collection, by name or id, with its process when the
    /// server says. One `GET`. A missing or hidden project is `NotFound`.
    fn project_info(
        &self,
        connection: &Connection,
        project: &str,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<ProjectInfo, AppError>> + Send;

    /// The teams of one project (by id), the default one marked. `GET` only.
    fn list_teams(
        &self,
        connection: &Connection,
        project_id: &str,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<Vec<TeamInfo>, AppError>> + Send;
}

/// A boxed `Send` future, for the async methods of `dyn` port traits.
pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Produces the `Authorization` header values for one server.
///
/// PAT: one step, `Basic base64(":" + token)`, sent pre-emptively.
/// Negotiate/NTLM: several steps; each `WWW-Authenticate` challenge from a 401 is fed back.
/// Entra ID: one step, `Bearer <access token>`; the access token is renewed (`renew`) from
/// the refresh token over the Microsoft identity platform, never over the Azure DevOps
/// transport.
pub trait Authenticator: Send + Sync {
    /// Starts a handshake for `host` (Kerberos uses it for the SPN `HTTP/host`).
    fn begin(&self, host: &str) -> Result<Box<dyn AuthExchange>, AppError>;

    /// Bearer tokens: gets a new access token when the one held is missing or about to
    /// expire, or is `rejected` (the `Authorization` value the server refused). `Ok(true)`: a
    /// new token is in place, so a refused request may be sent once more. Called by the
    /// transport before each handshake and once after a refusal. Default: nothing to renew.
    fn renew<'a>(&'a self, _rejected: Option<&'a Secret>) -> BoxFuture<'a, Result<bool, AppError>> {
        Box::pin(async { Ok(false) })
    }

    /// The refresh token, when the identity platform gave a new one since this authenticator
    /// was made, for the caller to keep instead of the old one. Default: none.
    fn new_refresh_token(&self) -> Option<Secret> {
        None
    }

    /// `true` when its credentials may go only to Azure DevOps Services over HTTPS (Entra
    /// ID's Bearer token), whatever connection the transport is given: the transport refuses
    /// any other target before a request. Default: `false`.
    fn services_https_only(&self) -> bool {
        false
    }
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

/// Picks the `Authenticator` for the connection's `auth` kind.
pub trait AuthFactory {
    /// `token` is the stored PAT, or the Entra ID refresh token; `None` for Windows
    /// integrated authentication.
    fn authenticator(
        &self,
        connection: &Connection,
        token: Option<Secret>,
    ) -> Result<Box<dyn Authenticator>, AppError>;

    /// Entra ID with no refresh token stored: one step of an interactive sign-in for
    /// `connection`, driven by repeated calls (the device code flow). `start`: the user asked
    /// for this sign-in, so one starts if none is in progress; otherwise a `NoToken` error that
    /// asks for the browser sign-in. Returns the refresh token once the user signed in, for the
    /// caller to store. Until then, a `NoToken` error whose message tells the user where to go
    /// and which code to enter. Default: not supported.
    fn sign_in(
        &self,
        _connection: &Connection,
        _start: bool,
    ) -> impl Future<Output = Result<Secret, AppError>> + Send {
        async {
            Err(AppError::new(
                ErrorCode::NoToken,
                "No Entra ID sign-in is saved for this connection.",
            ))
        }
    }

    /// Entra ID: an interactive sign-in for `connection` in the system browser, which `open`
    /// opens at the address it is given. Returns the refresh token, for the caller to store.
    /// Default: not supported.
    fn browser_sign_in<O>(
        &self,
        _connection: &Connection,
        _open: O,
    ) -> impl Future<Output = Result<Secret, AppError>> + Send
    where
        O: FnOnce(&str) -> Result<(), AppError> + Send,
    {
        async {
            Err(AppError::new(
                ErrorCode::NotImplemented,
                "Browser sign-in is not available here.",
            ))
        }
    }

    /// Forgets what the authenticators of `connection` hold in memory (Entra ID: the access
    /// token and a sign-in in progress), when its stored credentials are deleted. Default:
    /// nothing held.
    fn sign_out(&self, _connection: &Connection) {}
}

/// Where the token is kept: one entry per `key`, which is `Connection::token_key` (one per
/// server and collection), or `Settings::legacy_keyring_account` for a token saved by 0.3.
pub trait SecretStore {
    fn get(&self, key: &str) -> Result<Option<Secret>, AppError>;
    fn set(&self, key: &str, token: &str) -> Result<(), AppError>;
    /// Deleting a missing entry is not an error.
    fn delete(&self, key: &str) -> Result<(), AppError>;
}

pub trait SettingsStore {
    /// `None` on first launch.
    fn load(&self) -> Option<Settings>;
    fn save(&self, settings: &Settings) -> Result<(), AppError>;
}

/// The saved process profiles, by id (`settings::is_valid_id`).
pub trait ProfileStore {
    /// Every saved profile, each with its `id` set. Unreadable ones are left out.
    fn list(&self) -> Vec<Profile>;
    /// `None` if there is no readable profile with this id.
    fn load(&self, id: &str) -> Option<Profile>;
    /// Saves under `profile.id`, which must be valid; replaces a profile with the same id.
    fn save(&self, profile: &Profile) -> Result<(), AppError>;
    /// Deletes the profile with this id (a local file only). No profile with it is not an error.
    fn delete(&self, id: &str) -> Result<(), AppError>;
}

/// Built-in presets (Agile, Scrum, CMMI, Basic), the last fallback.
pub trait PresetCatalog {
    fn presets(&self) -> Vec<Profile>;
}

/// The last data of each project, by project id.
pub trait CacheStore {
    fn load(&self, project_id: &str) -> Option<Cache>;
    fn save(&self, project_id: &str, cache: &Cache) -> Result<(), AppError>;
    /// Removing a missing cache is not an error.
    fn clear(&self, project_id: &str);
}
