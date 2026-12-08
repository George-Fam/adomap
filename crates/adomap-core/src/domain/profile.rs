//! Process profile: everything the app must know about a server's process to read and draw its
//! work items. Built by "Detect process", edited by the user, or loaded from a preset (data files in
//! `crates/adomap-core/presets/`). Refreshes render from the saved profile and never re-detect.
//!
//! Nothing here names a type, state, field or link: those come from the profile's data.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::error::{AppError, ErrorCode};
use super::work_item::StateCategory;

/// Current profile file format. Bumped on any incompatible change.
pub const PROFILE_FORMAT: u32 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Profile {
    /// File format version, `PROFILE_FORMAT` when written by this build.
    pub format: u32,
    /// Display name, e.g. "Detected from Demo" or "Agile (preset)".
    pub name: String,
    pub origin: ProfileOrigin,
    /// Hierarchy levels, top-down (for example portfolio levels, then requirements, then tasks).
    pub levels: Vec<Level>,
    /// Every known work item type, with its states. Types not in any level are still mapped.
    pub types: Vec<TypeDef>,
    /// Types left out of the query and the map.
    #[serde(default)]
    pub hidden_types: Vec<String>,
    /// States (by name, any type) left out of the map.
    #[serde(default)]
    pub hidden_states: Vec<String>,
    pub links: LinkMap,
    pub fields: FieldMap,
    /// States (by name, any type) that mean "blocked". Set by the user; detection leaves it empty.
    #[serde(default)]
    pub blocked_states: Vec<String>,
    /// Work item types that stand for an external dependency. Set by the user; detection leaves
    /// it empty.
    #[serde(default)]
    pub dependency_types: Vec<String>,
    /// Extra WIQL condition joined with `AND` to the generated `WHERE` clause. Empty for none.
    #[serde(default)]
    pub wiql_filter: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProfileOrigin {
    /// Built by "Detect process". `at` is Unix seconds.
    Detected {
        #[ts(type = "number")]
        at: u64,
    },
    /// Loaded unchanged from a preset; `id` is the preset file stem.
    Preset { id: String },
    /// Changed by the user after detection or preset loading.
    Edited,
}

/// One hierarchy level, e.g. "Epics" holding the type "Epic".
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Level {
    pub name: String,
    /// Type names at this level. A type appears in at most one level.
    pub types: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TypeDef {
    pub name: String,
    /// Hex colour without `#` as the server gives it, e.g. "FF7B00". Empty if unknown.
    #[serde(default)]
    pub color: String,
    pub states: Vec<StateDef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct StateDef {
    pub name: String,
    pub category: StateCategory,
    /// Hex colour without `#`. Empty if unknown.
    #[serde(default)]
    pub color: String,
}

/// Link type reference names.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LinkMap {
    /// Relation on a child that points to its parent.
    pub parent: String,
    /// Link types drawn as dependencies. Empty when the process has none in use.
    #[serde(default)]
    pub dependencies: Vec<DependencyLink>,
}

/// A directed link pair. On item A, `forward` to B means A is the predecessor of B;
/// `reverse` to B means B is the predecessor of A.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct DependencyLink {
    pub forward: String,
    pub reverse: String,
}

/// Field reference names. Every `Option` field may be absent: it differs per process, is custom,
/// or the server lacks it. An absent field leaves the matching `WorkItem` value at `None`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct FieldMap {
    pub id: String,
    pub project: String,
    pub title: String,
    pub item_type: String,
    pub state: String,
    pub iteration: String,
    pub tags: String,
    pub assignee: String,
    #[serde(default)]
    pub priority: Option<String>,
    #[serde(default)]
    pub points: Option<String>,
    /// Free-text reason an item is blocked. Usually a custom field; never detected.
    #[serde(default)]
    pub blocked_reason: Option<String>,
    /// Owner outside the team (identity or text). Usually a custom field; never detected.
    #[serde(default)]
    pub external_owner: Option<String>,
    /// Date of the last change to the item.
    #[serde(default)]
    pub changed_date: Option<String>,
    /// Date of the last state change.
    #[serde(default)]
    pub state_change_date: Option<String>,
    /// Date the item was closed (moved to a completed state).
    #[serde(default)]
    pub closed_date: Option<String>,
    /// Planned delivery date.
    #[serde(default)]
    pub target_date: Option<String>,
    /// Backlog order (lower is higher on the backlog).
    #[serde(default)]
    pub backlog_rank: Option<String>,
}

/// Result of "Detect process": a profile to review, and what the user should know about it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Detection {
    pub profile: Profile,
    pub notes: Vec<DetectionNote>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DetectionNote {
    pub severity: NoteSeverity,
    pub message: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NoteSeverity {
    /// Which source was used, e.g. "levels from backlog configuration".
    Info,
    /// A fallback was used or the data disagrees with the levels (shown, never resolved silently).
    Warning,
}

impl Profile {
    /// Checks a profile before it is saved, by any host: the format is this build's
    /// (`PROFILE_FORMAT`) and there is at least one level. The error is `invalid_input`.
    pub fn validate(&self) -> Result<(), AppError> {
        if self.format != PROFILE_FORMAT {
            return Err(AppError::new(
                ErrorCode::InvalidInput,
                format!(
                    "Unsupported profile format {} (this version reads {PROFILE_FORMAT}).",
                    self.format
                ),
            ));
        }
        if self.levels.is_empty() {
            return Err(AppError::new(
                ErrorCode::InvalidInput,
                "A profile needs at least one level.",
            ));
        }
        Ok(())
    }

    /// Index of the level holding `item_type`, top-down from 0.
    pub fn level_of(&self, item_type: &str) -> Option<usize> {
        self.levels
            .iter()
            .position(|l| l.types.iter().any(|t| t == item_type))
    }

    /// Category of `state` for `item_type`, if the profile knows the pair.
    pub fn category_of(&self, item_type: &str, state: &str) -> Option<StateCategory> {
        self.types
            .iter()
            .find(|t| t.name == item_type)?
            .states
            .iter()
            .find(|s| s.name == state)
            .map(|s| s.category)
    }
}
