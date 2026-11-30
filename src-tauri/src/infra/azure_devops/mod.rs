//! Azure DevOps Server adapter.
//!
//! - `transport`: the trait `fetch` and `discovery` use; `http`: the real one (TLS, auth handshake,
//!   `api-version` probe, read-only allowlist).
//! - `wire`: REST bodies. `fetch`: WIQL (IDs only) then `workitemsbatch` in chunks of 200.
//! - `discovery`: process discovery into a `Profile`.
pub mod discovery;
pub mod fetch;
pub mod http;
pub mod transport;
pub mod wire;

use crate::domain::error::AppError;
use crate::domain::profile::{Detection, Profile};
use crate::domain::settings::Settings;
use crate::domain::work_item::Snapshot;
use crate::services::ports::{Authenticator, ProcessSource, WorkItemSource};

use self::http::HttpTransport;

#[derive(Clone, Default)]
pub struct AzureDevOpsSource;

impl WorkItemSource for AzureDevOpsSource {
    async fn fetch_all(
        &self,
        settings: &Settings,
        profile: &Profile,
        auth: &dyn Authenticator,
    ) -> Result<Snapshot, AppError> {
        let transport = HttpTransport::new(settings, auth)?;
        fetch::fetch_all(&transport, settings, profile).await
    }
}

impl ProcessSource for AzureDevOpsSource {
    async fn detect(
        &self,
        settings: &Settings,
        auth: &dyn Authenticator,
        presets: &[Profile],
    ) -> Result<Detection, AppError> {
        let transport = HttpTransport::new(settings, auth)?;
        discovery::detect(&transport, settings, presets).await
    }
}
