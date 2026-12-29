pub mod http;

pub use adomap_core::azure_devops::{discovery, fetch, history, request, transport, wire};

use std::collections::BTreeSet;

use crate::domain::dto::{ProjectInfo, TeamInfo};
use crate::domain::error::AppError;
use crate::domain::history::{HistoryRequest, HistoryResult};
use crate::domain::profile::{Detection, Profile};
use crate::domain::settings::{Connection, ProjectOverlay, Target};
use crate::domain::work_item::Snapshot;
use crate::services::ports::{Authenticator, AzureDevOpsClient};
use crate::services::unix_now;

use self::http::HttpTransport;

#[derive(Clone, Default)]
pub struct AzureDevOpsSource;

impl AzureDevOpsClient for AzureDevOpsSource {
    async fn fetch_all(
        &self,
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        auth: &dyn Authenticator,
    ) -> Result<Snapshot, AppError> {
        let transport = HttpTransport::new(target, auth)?;
        fetch::fetch_teams(&transport, target, profile, overlay).await
    }

    async fn fetch_history(
        &self,
        target: &Target,
        profile: &Profile,
        overlay: &ProjectOverlay,
        request: &HistoryRequest,
        auth: &dyn Authenticator,
    ) -> Result<HistoryResult, AppError> {
        let transport = HttpTransport::new(target, auth)?;
        history::fetch_history(&transport, target, profile, overlay, request, unix_now()).await
    }

    async fn detect(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
        presets: &[Profile],
    ) -> Result<Detection, AppError> {
        let transport = HttpTransport::new(target, auth)?;
        discovery::detect(&transport, target, presets, unix_now).await
    }

    async fn check(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
        presets: &[Profile],
    ) -> Result<Detection, AppError> {
        let transport = HttpTransport::new(target, auth)?;
        discovery::check(&transport, target, presets, unix_now).await
    }

    async fn field_names(
        &self,
        target: &Target,
        auth: &dyn Authenticator,
    ) -> Result<BTreeSet<String>, AppError> {
        let transport = HttpTransport::new(target, auth)?;
        discovery::field_names(&transport).await
    }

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

    async fn project_process(
        &self,
        connection: &Connection,
        project_id: &str,
        auth: &dyn Authenticator,
    ) -> Result<(String, String), AppError> {
        let transport = HttpTransport::new(&Target::collection(connection), auth)?;
        discovery::project_process(&transport, project_id).await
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
