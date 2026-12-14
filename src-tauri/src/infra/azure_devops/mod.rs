//! Azure DevOps Server adapter.
//!
//! - `http`: the native `Transport` (TLS, auth handshake, `api-version` probe). It applies the
//!   request rules of `adomap_core::azure_devops::request`, the read-only allowlist included.
//! - From `adomap-core`, shared with the web extension: `transport` (the trait), `request`
//!   (URLs, allowlist, probe, status mapping, redaction), `wire` (REST bodies), `fetch` (WIQL
//!   then `workitemsbatch` in chunks of 200) and `discovery` (process discovery into a `Profile`).
pub mod http;

pub use adomap_core::azure_devops::{discovery, fetch, request, transport, wire};

use std::time::{SystemTime, UNIX_EPOCH};

use crate::domain::dto::{ProjectInfo, TeamInfo};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::{Detection, Profile};
use crate::domain::settings::{Connection, ProjectOverlay, Target};
use crate::domain::work_item::Snapshot;
use crate::services::ports::{Authenticator, ProcessSource, ProjectSource, WorkItemSource};

use self::http::HttpTransport;

#[derive(Clone, Default)]
pub struct AzureDevOpsSource;

impl WorkItemSource for AzureDevOpsSource {
    async fn fetch_all(
        &self,
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        auth: &dyn Authenticator,
    ) -> Result<Snapshot, AppError> {
        let transport = HttpTransport::new(target, auth)?.with_profile(profile);
        fetch::fetch_all(&transport, target, profile, overlay).await
    }
}

impl ProcessSource for AzureDevOpsSource {
    async fn detect(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
        presets: &[Profile],
    ) -> Result<Detection, AppError> {
        let transport = HttpTransport::new(target, auth)?;
        discovery::detect(&transport, target, presets, unix_now).await
    }
}

impl ProjectSource for AzureDevOpsSource {
    /// Not implemented yet (#9): project discovery comes with the Projects page.
    async fn list_projects(
        &self,
        _connection: &Connection,
        _auth: &dyn Authenticator,
    ) -> Result<Vec<ProjectInfo>, AppError> {
        Err(AppError::new(
            ErrorCode::NotImplemented,
            "Listing the projects of the collection is not available yet.",
        ))
    }

    /// Not implemented yet (#9).
    async fn list_teams(
        &self,
        _connection: &Connection,
        _project_id: &str,
        _auth: &dyn Authenticator,
    ) -> Result<Vec<TeamInfo>, AppError> {
        Err(AppError::new(
            ErrorCode::NotImplemented,
            "Listing the teams of a project is not available yet.",
        ))
    }
}

/// The current time in Unix seconds; 0 if the clock is before 1970.
fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
