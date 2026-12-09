use serde::{Deserialize, Serialize};

use super::work_item::Snapshot;

/// Last valid data of one project (the desktop keeps `cache/<project id>.json`), with the
/// server, collection and project name it came from, so a settings change invalidates it.
/// The shape did not change in 0.4; only the file moved.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cache {
    pub server_url: String,
    pub collection: String,
    pub project: String,
    pub fetched_at: u64,
    pub data: Snapshot,
}
