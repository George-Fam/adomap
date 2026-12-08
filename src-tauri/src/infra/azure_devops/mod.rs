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
        discovery::detect(&transport, settings, presets, unix_now).await
    }
}

/// The current time in Unix seconds; 0 if the clock is before 1970.
fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
