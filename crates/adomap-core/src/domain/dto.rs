//! Types crossing the Tauri IPC boundary. Written in Rust, generated for the page (ts-rs).
use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::profile::Profile;
use super::settings::{ProfileSource, Settings};
use super::work_item::Snapshot;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AppSnapshot {
    /// `None` on first launch: the page opens the settings dialog.
    pub settings: Option<Settings>,
    pub has_token: bool,
    /// Process profile of the active project (`settings::resolve_profile`); `None` until one
    /// is detected or loaded from a preset and saved.
    pub profile: Option<Profile>,
    /// How `profile` was found. `None` without a profile.
    pub profile_source: Option<ProfileSource>,
    /// Every saved process profile of the collection. In the web extension, a project is
    /// counted once its hub has been opened.
    pub profiles: Vec<ProfileSummary>,
    /// Last data of the active project.
    pub data: Option<Snapshot>,
    /// Unix seconds of the last successful fetch.
    #[ts(type = "number | null")]
    pub fetched_at: Option<u64>,
    /// What the user should know about the app's own data, e.g. a failed or partial
    /// migration of the previous version's files. Shown until the app restarts.
    pub warnings: Vec<String>,
}

/// A saved process profile, without its details, and the projects using it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProfileSummary {
    pub id: String,
    pub name: String,
    /// Empty when unknown.
    pub process_template_id: String,
    /// Ids of the tracked projects that resolve to this profile.
    pub projects: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Refreshed {
    pub data: Snapshot,
    #[ts(type = "number")]
    pub fetched_at: u64,
    /// The active project's profile as saved now, when this refresh changed it: new optional
    /// fields filled from the server (`profile_rules::fill_new_fields`). `None` otherwise.
    #[serde(default)]
    pub profile: Option<Profile>,
    /// Told to the user once, e.g. "Profile updated: Activated date set from the server."
    #[serde(default)]
    pub notice: Option<String>,
}

/// The web extension bridge's `fill_profile_fields` answer: the shared profile with its new
/// optional fields filled from the server (`profile_rules::fill_new_fields`), for the extension
/// to save.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProfileFill {
    /// The profile with the fields set; `None` when none was set.
    pub profile: Option<Profile>,
    /// What to tell the user (`profile_rules::filled_notice`); `None` when none was set.
    pub notice: Option<String>,
    /// The project's field references, when they were read or given: the extension keeps them
    /// per process so it asks once. `None` when no field needed them (no request).
    pub fields: Option<Vec<String>>,
}

/// What the settings dialog submits: the whole settings, normalised by the host
/// (`Settings::normalized`), and the connection's token. An empty `token` keeps the stored one.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SettingsForm {
    pub settings: Settings,
    pub token: String,
}

// Written by hand so the token is never printed (same as `Secret`).
impl fmt::Debug for SettingsForm {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettingsForm")
            .field("settings", &self.settings)
            .field("token", &"<redacted>")
            .finish()
    }
}

/// A project of the collection, as the server lists it (`list_projects`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectInfo {
    /// GUID, lowercase.
    pub id: String,
    pub name: String,
    /// Process template id (`templateTypeId`, lowercase). Empty when the server does not say.
    pub process_template_id: String,
    /// Process name, e.g. the inherited process's name. Empty when unknown.
    pub process_name: String,
}

/// A team of a project, as the server lists it (`list_teams`), for the team picker.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TeamInfo {
    pub id: String,
    pub name: String,
    /// Whether it is the project's default team.
    pub is_default: bool,
}
