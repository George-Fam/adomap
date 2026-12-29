use std::collections::BTreeSet;
use std::future::Future;
use std::pin::Pin;

use crate::domain::cache::Cache;
use crate::domain::dto::{ProjectInfo, TeamInfo};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::history::{HistoryRequest, HistoryResult};
use crate::domain::mark::Marks;
use crate::domain::profile::{Detection, Profile};
use crate::domain::secret::Secret;
use crate::domain::settings::{Connection, ProjectOverlay, Settings, Target};
use crate::domain::work_item::Snapshot;

pub trait AzureDevOpsClient {
    fn fetch_all(
        &self,
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<Snapshot, AppError>> + Send;

    fn fetch_history(
        &self,
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        request: &HistoryRequest,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<HistoryResult, AppError>> + Send;

    fn detect(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
        presets: &[Profile],
    ) -> impl Future<Output = Result<Detection, AppError>> + Send;

    /// The process as it is now, to compare a saved profile with. A few small requests.
    fn check(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
        presets: &[Profile],
    ) -> impl Future<Output = Result<Detection, AppError>> + Send;

    fn field_names(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<BTreeSet<String>, AppError>> + Send;

    fn list_projects(
        &self,
        connection: &Connection,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<Vec<ProjectInfo>, AppError>> + Send;

    /// Returns `ErrorCode::NotFound` for both missing and hidden projects.
    fn project_info(
        &self,
        connection: &Connection,
        project: &str,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<ProjectInfo, AppError>> + Send;

    /// Id and name of the project's process, in one request. The id is empty with the XML process
    /// model, where a project keeps the process it was created with, and when the server does not
    /// tell it.
    fn project_process(
        &self,
        connection: &Connection,
        project_id: &str,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<(String, String), AppError>> + Send;

    fn list_teams(
        &self,
        connection: &Connection,
        project_id: &str,
        auth: &dyn Authenticator,
    ) -> impl Future<Output = Result<Vec<TeamInfo>, AppError>> + Send;
}

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Produces `Authorization` headers; Entra ID token renewal must use the Microsoft identity platform, never the Azure DevOps transport.
pub trait Authenticator: Send + Sync {
    fn begin(&self, host: &str) -> Result<Box<dyn AuthExchange>, AppError>;

    fn renew<'a>(&'a self, _rejected: Option<&'a Secret>) -> BoxFuture<'a, Result<bool, AppError>> {
        Box::pin(async { Ok(false) })
    }

    fn new_refresh_token(&self) -> Option<Secret> {
        None
    }

    // Security boundary: when true, the transport refuses any target other than
    // Azure DevOps Services over HTTPS before sending credentials.
    fn services_https_only(&self) -> bool {
        false
    }
}

// Single-use per handshake; never reuse across connections.
pub trait AuthExchange: Send {
    /// Called with `None` for a pre-emptive header, then once per 401 with all `WWW-Authenticate` values joined by `, ` so scheme selection sees every offer.
    fn next(&mut self, challenge: Option<&str>) -> Result<Option<Secret>, AppError>;

    /// Called once per HTTPS handshake before the first challenge with the server's leaf certificate DER (for RFC 5929 channel binding).
    fn set_server_certificate(&mut self, _der: &[u8]) {}

    /// Called with the final 2xx response's `WWW-Authenticate` values before accepting its body; an error rejects the response.
    fn finish(&mut self, _challenges: &[String]) -> Result<(), AppError> {
        Ok(())
    }
}

pub trait AuthFactory {
    fn authenticator(
        &self,
        connection: &Connection,
        token: Option<Secret>,
    ) -> Result<Box<dyn Authenticator>, AppError>;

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

    fn sign_out(&self, _connection: &Connection) {}
}

pub trait SecretStore {
    fn get(&self, key: &str) -> Result<Option<Secret>, AppError>;
    fn set(&self, key: &str, token: &str) -> Result<(), AppError>;
    fn delete(&self, key: &str) -> Result<(), AppError>;
}

pub trait SettingsStore {
    fn load(&self) -> Option<Settings>;
    fn save(&self, settings: &Settings) -> Result<(), AppError>;
}

pub trait ProfileStore {
    fn list(&self) -> Vec<Profile>;
    fn load(&self, id: &str) -> Option<Profile>;
    fn save(&self, profile: &Profile) -> Result<(), AppError>;
    fn delete(&self, id: &str) -> Result<(), AppError>;

    /// Saves `profile` and keeps `previous` as the version before, in one step. `save` keeps the
    /// version before that is there. A store that keeps none has these defaults.
    fn replace(&self, profile: &Profile, _previous: &Profile) -> Result<(), AppError> {
        self.save(profile)
    }
    fn load_previous(&self, _id: &str) -> Option<Profile> {
        None
    }
}

pub trait CacheStore {
    fn load(&self, project_id: &str) -> Option<Cache>;
    fn save(&self, project_id: &str, cache: &Cache) -> Result<(), AppError>;
    fn clear(&self, project_id: &str);

    // The readings of "What changed" live beside the cache and go with it when the sign-in changes. Only the
    // desktop app has them: adomap-cli keeps these defaults and never reads or writes one.
    fn load_marks(&self, _project_id: &str) -> Option<Marks> {
        None
    }
    fn save_marks(&self, _project_id: &str, _marks: &mut Marks) -> Result<(), AppError> {
        Err(AppError::new(
            ErrorCode::NotImplemented,
            "Readings are kept in the desktop app only.",
        ))
    }
    fn clear_marks(&self, _project_id: &str) {}
}
