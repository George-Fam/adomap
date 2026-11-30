//! Fetch (wave 1, `fetch` worker): WIQL built from the profile (visible level types, hidden
//! types excluded, `wiql_filter` appended), then `workitemsbatch` by 200 with relations, then
//! iterations; mapping to `WorkItem` uses only the profile's field and link names.
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::settings::Settings;
use crate::domain::work_item::Snapshot;

use super::transport::Transport;

pub async fn fetch_all<T: Transport>(
    _transport: &T,
    _settings: &Settings,
    _profile: &Profile,
) -> Result<Snapshot, AppError> {
    Err(AppError::new(
        ErrorCode::NotImplemented,
        "Fetching work items is not implemented yet.",
    ))
}
