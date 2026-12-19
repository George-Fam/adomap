//! Azure DevOps Server adapter.
//!
//! - `http`: the native `Transport` (TLS, auth handshake, `api-version` probe). It applies the
//!   request rules of `adomap_core::azure_devops::request`, the read-only allowlist included.
//! - From `adomap-core`, shared with the web extension: `transport` (the trait), `request`
//!   (URLs, allowlist, probe, status mapping, redaction), `wire` (REST bodies), `fetch` (WIQL
//!   then `workitemsbatch` in chunks of 200) and `discovery` (process discovery into a `Profile`, the projects and teams of a collection).
pub mod http;

pub use adomap_core::azure_devops::{discovery, fetch, history, request, transport, wire};

use std::collections::BTreeSet;

use crate::domain::dto::{ProjectInfo, TeamInfo};
use crate::domain::error::AppError;
use crate::domain::history::{HistoryRequest, HistoryResult};
use crate::domain::profile::{Detection, Profile};
use crate::domain::settings::{Connection, ProjectOverlay, Target};
use crate::domain::work_item::Snapshot;
use crate::services::ports::{
    Authenticator, HistorySource, ProcessSource, ProjectSource, WorkItemSource,
};
use crate::services::unix_now;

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

impl HistorySource for AzureDevOpsSource {
    async fn fetch_history(
        &self,
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        request: &HistoryRequest,
        auth: &dyn Authenticator,
    ) -> Result<HistoryResult, AppError> {
        let transport = HttpTransport::new(target, auth)?.with_profile(profile);
        history::fetch_history(&transport, target, profile, overlay, request, unix_now()).await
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

    async fn field_names(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
    ) -> Result<BTreeSet<String>, AppError> {
        let transport = HttpTransport::new(target, auth)?;
        discovery::field_names(&transport).await
    }
}

impl ProjectSource for AzureDevOpsSource {
    async fn list_projects(
        &self,
        connection: &Connection,
        auth: &dyn Authenticator,
    ) -> Result<Vec<ProjectInfo>, AppError> {
        let transport = HttpTransport::new(&Target::collection(connection), auth)?;
        discovery::list_projects(&transport).await
    }

    async fn project_info(
        &self,
        connection: &Connection,
        project: &str,
        auth: &dyn Authenticator,
    ) -> Result<ProjectInfo, AppError> {
        let transport = HttpTransport::new(&Target::collection(connection), auth)?;
        discovery::project_info(&transport, project).await
    }

    async fn list_teams(
        &self,
        connection: &Connection,
        project_id: &str,
        auth: &dyn Authenticator,
    ) -> Result<Vec<TeamInfo>, AppError> {
        let transport = HttpTransport::new(&Target::collection(connection), auth)?;
        discovery::list_teams(&transport, project_id).await
    }
}
