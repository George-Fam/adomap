use serde::{Deserialize, Serialize};

use super::work_item::Snapshot;

/// Last valid data, with the server and project it came from so a settings change invalidates it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cache {
    pub server_url: String,
    pub collection: String,
    pub project: String,
    pub fetched_at: u64,
    pub data: Snapshot,
}
