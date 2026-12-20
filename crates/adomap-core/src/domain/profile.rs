//! Process profile: everything the app must know about a server's process to read and draw its
//! work items. Built by "Detect process", edited by the user, or loaded from a preset (data files in
//! `crates/adomap-core/presets/`). Refreshes render from the saved profile and never re-detect.
//!
//! Nothing here names a type, state, field or link: those come from the profile's data.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::error::{AppError, ErrorCode};
use super::settings::is_valid_id;
use super::work_item::StateCategory;

/// Longest name part of a new profile id, so a numeric suffix still fits `is_valid_id`.
const MAX_ID_STEM: usize = 48;

/// A new profile id from its display name, not in `taken`: the name in lowercase ASCII
/// letters and digits joined by `-` (`profile` if none is left), then `-2`, `-3`, ... until
/// it is free and valid (`con` becomes `con-2`).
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

/// A process profile: the part shared by every project on the same process. What only
/// concerns one project is in its `settings::ProjectOverlay`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Profile {
    /// File format version, `PROFILE_FORMAT` when written by this build.
    pub format: u32,
    /// Id of the saved profile (`settings::is_valid_id`); the desktop stores it as
    /// `profiles/<id>.json`. Empty for a profile not saved yet (detected, preset, imported):
    /// saving it assigns one.
    #[serde(default)]
    pub id: String,
    /// Display name, e.g. "Detected from Demo" or "Agile (preset)".
    pub name: String,
    pub origin: ProfileOrigin,
    /// Process template id (`templateTypeId`, lowercase) the profile was detected from.
    /// Empty when unknown (presets, profiles from before 0.4).
    #[serde(default)]
    pub process_template_id: String,
    /// Hierarchy levels, top-down (for example portfolio levels, then requirements, then tasks).
    pub levels: Vec<Level>,
    /// Every known work item type, with its states. Types not in any level are still mapped.
    pub types: Vec<TypeDef>,
    /// Types left out of the query and the map, in every project using the profile. A project
    /// hides more with its overlay.
    #[serde(default)]
    pub hidden_types: Vec<String>,
    /// States (by name, any type) left out of the map, in every project using the profile.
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
    /// Keys of optional `FieldMap` entries (e.g. `activated_date`) the user left empty on
    /// purpose: the hosts never fill them from the server (`profile_rules::fill_new_fields`).
    /// Set by the profile editor; choosing a field removes its key. Unknown keys are kept and
    /// ignored. Added in 0.5; older profiles read with none.
    #[serde(default)]
    pub declined_fields: Vec<String>,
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
    /// Yes/No field that marks an item blocked whatever its state, such as the stock processes'
    /// "Blocked" field. Detected when the server lists a field a preset names for it and the
    /// levels' types use it. Added in 0.7; older profiles read without it.
    #[serde(default)]
    pub blocked_flag: Option<String>,
    /// Owner outside the team (identity or text). Usually a custom field; never detected.
    #[serde(default)]
    pub external_owner: Option<String>,
    /// Date of the last change to the item.
    #[serde(default)]
    pub changed_date: Option<String>,
    /// Date of the last state change.
    #[serde(default)]
    pub state_change_date: Option<String>,
    /// Date the item was activated (moved to an in-progress state), for cycle time and the
    /// age of work in progress. Added in 0.5; older profiles read without it.
    #[serde(default)]
    pub activated_date: Option<String>,
    /// Date the item was closed (moved to a completed state).
    #[serde(default)]
    pub closed_date: Option<String>,
    /// Planned delivery date.
    #[serde(default)]
    pub target_date: Option<String>,
    /// Backlog order (lower is higher on the backlog).
    #[serde(default)]
    pub backlog_rank: Option<String>,
    /// Area path, for a project overlay's `area_path`. Taken from the presets, never detected.
    #[serde(default)]
    pub area_path: Option<String>,
}

/// Result of "Detect process": a profile to review, and what the user should know about it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Detection {
    pub profile: Profile,
    pub notes: Vec<DetectionNote>,
    /// Short name ("Agile") of the preset sharing the most types with the server, which the system
    /// fields and the parent link came from. `None` when no preset shares a type. Added in 0.6.
    #[serde(default)]
    pub closest_preset: Option<String>,
    /// Reference names of the project's custom text fields (a text type, outside the `System.`
    /// and `Microsoft.` namespaces), by display name: suggestions for the blocked reason field,
    /// never chosen. Empty when the fields could not be listed. Added in 0.7.
    #[serde(default)]
    pub custom_text_fields: Vec<String>,
    /// Reference names of every field the server lists for the project, sorted: the page keeps a
    /// field the user picked on a re-detect only if the server still has it. Empty when the fields
    /// could not be listed. Added in 0.7.
    #[serde(default)]
    pub server_fields: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct DetectionNote {
    pub severity: NoteSeverity,
    /// Where the page shows the note. Added in 0.6; a note without one reads as `info`.
    #[serde(default)]
    pub kind: NoteKind,
    pub message: String,
    /// The parts of the profile the note is about, for the page to lead to; empty when it is
    /// about none (e.g. a source used). Added in 0.6.
    #[serde(default)]
    pub targets: Vec<NoteTarget>,
}

/// A part of the profile editor a detection note is about: a section, a checkbox column of the
/// types or states table, or one optional field.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(tag = "part", rename_all = "snake_case")]
pub enum NoteTarget {
    Levels,
    Types,
    States,
    /// The parent and dependency link types.
    Links,
    /// The field map as a whole (e.g. system fields).
    Fields,
    /// `Profile::blocked_states`: which states mean blocked.
    BlockedStates,
    /// `Profile::dependency_types`: which types stand for work outside the team.
    DependencyTypes,
    /// One optional field of the field map.
    Field {
        field: OptionalField,
    },
}

/// The `FieldMap` entries that may be empty (`None`), by their key (as in
/// `Profile::declined_fields`).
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

/// What a detection note asks of the user, for the page to group notes by.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum NoteKind {
    /// What was used or found; nothing to do. Shown with the detection details.
    #[default]
    Info,
    /// A fallback or a mismatch to review.
    Warning,
    /// Something detection could not fill: the user sets it in the profile if the process has it.
    NotDetected,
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
        if !self.id.is_empty() && !is_valid_id(&self.id) {
            return Err(AppError::new(
                ErrorCode::InvalidInput,
                "Invalid process profile id.",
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
