//! Provider-neutral work item model. Nothing here knows about Azure DevOps field names:
//! the code in `azure_devops` maps the server's fields into these types.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Coarse state, taken from the process definition's state categories rather than state names,
/// so custom states ("Ready for Work", "Completed"...) still land in the right bucket.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum StateCategory {
    #[default]
    Proposed,
    InProgress,
    Resolved,
    Completed,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct WorkItem {
    pub id: u32,
    pub title: String,
    /// Process-specific type name, e.g. "Epic", "User Story", "External Dependency".
    pub item_type: String,
    pub state: String,
    pub state_category: StateCategory,
    pub parent: Option<u32>,
    /// Iteration path, e.g. "Project\\Sprint 1". Empty when unplanned.
    pub iteration: String,
    pub tags: Vec<String>,
    pub points: Option<f64>,
    pub priority: Option<u8>,
    pub assignee: Option<String>,
    pub url: String,
    /// Why the item is blocked, from the profile's `blocked_reason` field. `None` when the
    /// profile names no such field or the item has no value.
    #[serde(default)]
    pub blocked_reason: Option<String>,
    /// Display name (identity) or text of the owner outside the team, from `external_owner`.
    #[serde(default)]
    pub external_owner: Option<String>,
    /// Last change, ISO 8601 as the server gives it.
    #[serde(default)]
    pub changed: Option<String>,
    /// Last state change, ISO 8601 as the server gives it.
    #[serde(default)]
    pub state_changed: Option<String>,
    /// Activated date (from the profile's `activated_date`), ISO 8601 as the server gives it.
    #[serde(default)]
    pub activated: Option<String>,
    /// Closed (completed) date, ISO 8601 as the server gives it.
    #[serde(default)]
    pub closed: Option<String>,
    /// Target (planned delivery) date, ISO 8601 as the server gives it.
    #[serde(default)]
    pub target: Option<String>,
    /// Backlog order from the profile's `backlog_rank` field; lower comes first.
    #[serde(default)]
    pub rank: Option<f64>,
}

/// A dependency link: `predecessor` must finish before `successor`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Dependency {
    pub predecessor: u32,
    pub successor: u32,
}

/// An iteration (sprint) of the project.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct Iteration {
    /// Same form as `WorkItem::iteration`, e.g. "Project\\Sprint 1".
    pub path: String,
    pub name: String,
    /// ISO 8601 as the server gives it; `None` when the iteration has no dates.
    pub start: Option<String>,
    pub finish: Option<String>,
}

/// Everything fetched in one refresh.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
pub struct Snapshot {
    pub items: Vec<WorkItem>,
    pub dependencies: Vec<Dependency>,
    /// In server order (tree order, depth first). Empty if the server gave none.
    #[serde(default)]
    pub iterations: Vec<Iteration>,
    /// Problems that did not stop the refresh (e.g. iterations unavailable), for display.
    #[serde(default)]
    pub warnings: Vec<String>,
}
