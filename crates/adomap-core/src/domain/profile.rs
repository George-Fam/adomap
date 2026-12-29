use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::error::{AppError, ErrorCode};
use super::process::{readable, ProcessShape};
use super::settings::is_valid_id;
use super::work_item::StateCategory;

/// Longest name part of a new profile id, so a numeric suffix still fits `is_valid_id`.
const MAX_ID_STEM: usize = 48;

pub fn new_profile_id(name: &str, taken: &[&str]) -> String {
    let mut stem = String::new();
    for c in name.chars().flat_map(char::to_lowercase) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            stem.push(c);
        } else if !stem.is_empty() && !stem.ends_with('-') {
            stem.push('-');
        }
    }
    stem.truncate(MAX_ID_STEM);
    let stem = match stem.trim_end_matches('-') {
        "" => "profile",
        s => s,
    };
    (1..)
        .map(|n| match n {
            1 => stem.to_string(),
            n => format!("{stem}-{n}"),
        })
        .find(|id| is_valid_id(id) && !taken.contains(&id.as_str()))
        .expect("an unbounded range has a free id")
}

/// Current profile file format. Bumped on any incompatible change. Format 2 moved
/// `wiql_filter` to the project overlay (`settings::ProjectOverlay`) and added `id` and
/// `process_template_id`.
pub const PROFILE_FORMAT: u32 = 2;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Profile {
    pub format: u32,
    #[serde(default)]
    pub id: String,
    pub name: String,
    pub origin: ProfileOrigin,
    /// Lowercase GUID of the process, or of the template that created an XML project. Empty when
    /// not known, for presets and pre-0.4 profiles.
    #[serde(default)]
    pub process_template_id: String,
    pub levels: Vec<Level>,
    pub types: Vec<TypeDef>,
    #[serde(default)]
    pub hidden_types: Vec<String>,
    #[serde(default)]
    pub hidden_states: Vec<String>,
    pub links: LinkMap,
    pub fields: FieldMap,
    #[serde(default)]
    pub blocked_states: Vec<String>,
    #[serde(default)]
    pub dependency_types: Vec<String>,
    /// Optional `FieldMap` keys the user left empty on purpose; hosts never auto-fill them.
    #[serde(default)]
    pub declined_fields: Vec<String>,
    /// What the process looked like when this profile was made or last reviewed. `None` for a
    /// preset and a profile saved by 0.8.0 or older: nothing to compare with.
    #[serde(default, with = "readable", skip_serializing_if = "Option::is_none")]
    #[ts(as = "Option<ProcessShape>", optional)]
    pub starting_point: Option<ProcessShape>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProfileOrigin {
    Detected {
        #[ts(type = "number")]
        at: u64,
    },
    Preset {
        id: String,
    },
    Edited,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Level {
    pub name: String,
    pub types: Vec<String>,
    /// The server's id of the backlog level. Both the process and a person can rename a level.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TypeDef {
    pub name: String,
    /// Hex colour without `#`.
    #[serde(default)]
    pub color: String,
    pub states: Vec<StateDef>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct StateDef {
    pub name: String,
    pub category: StateCategory,
    /// Hex colour without `#`.
    #[serde(default)]
    pub color: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct LinkMap {
    pub parent: String,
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
    #[serde(default)]
    pub blocked_reason: Option<String>,
    #[serde(default)]
    pub blocked_flag: Option<String>,
    #[serde(default)]
    pub external_owner: Option<String>,
    #[serde(default)]
    pub changed_date: Option<String>,
    #[serde(default)]
    pub state_change_date: Option<String>,
    #[serde(default)]
    pub activated_date: Option<String>,
    #[serde(default)]
    pub closed_date: Option<String>,
    #[serde(default)]
    pub target_date: Option<String>,
    /// Backlog order (lower is higher on the backlog).
    #[serde(default)]
    pub backlog_rank: Option<String>,
    #[serde(default)]
    pub area_path: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Detection {
    pub profile: Profile,
    pub notes: Vec<DetectionNote>,
    #[serde(default)]
    pub closest_preset: Option<String>,
    #[serde(default)]
    pub custom_text_fields: Vec<String>,
    #[serde(default)]
    pub server_fields: Vec<String>,
    /// Types of the levels that the project's default team hides, for `ProjectOverlay::hidden_types`. The
    /// profile has these levels, because it can be for all projects of the process.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub team_hidden_types: Vec<String>,
    /// What Azure DevOps calls the link types between work items, by reference name. For texts only,
    /// never saved in a profile.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(as = "Option<BTreeMap<String, String>>", optional)]
    pub link_names: BTreeMap<String, String>,
    /// Projects with the same process id can have different types, states and levels: with the XML
    /// process model an administrator updates each project by itself. Also set when the server does
    /// not tell the model.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub process_per_project: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DetectionNote {
    pub severity: NoteSeverity,
    #[serde(default)]
    pub kind: NoteKind,
    pub message: String,
    #[serde(default)]
    pub targets: Vec<NoteTarget>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "part", rename_all = "snake_case")]
pub enum NoteTarget {
    Levels,
    Types,
    States,
    Links,
    Fields,
    BlockedStates,
    DependencyTypes,
    Field { field: OptionalField },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum OptionalField {
    Priority,
    Points,
    BlockedReason,
    BlockedFlag,
    ExternalOwner,
    ChangedDate,
    StateChangeDate,
    ActivatedDate,
    ClosedDate,
    TargetDate,
    BacklogRank,
    AreaPath,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NoteKind {
    #[default]
    Info,
    Warning,
    NotDetected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NoteSeverity {
    Info,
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
        if !self.id.is_empty() && !is_valid_id(&self.id) {
            return Err(AppError::new(
                ErrorCode::InvalidInput,
                "Invalid process profile id.",
            ));
        }
        Ok(())
    }

    pub fn level_of(&self, item_type: &str) -> Option<usize> {
        self.levels
            .iter()
            .position(|l| l.types.iter().any(|t| t == item_type))
    }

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
