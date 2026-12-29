use std::collections::BTreeMap;
use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::profile::Profile;
use super::profile_rules::ProfileRole;
use super::settings::{ProfileSource, Settings};
use super::work_item::Snapshot;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AppSnapshot {
    pub settings: Option<Settings>,
    pub has_token: bool,
    pub profile: Option<Profile>,
    pub profile_source: Option<ProfileSource>,
    /// What `profile` is to the active project.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile_role: Option<ProfileRole>,
    /// Ids of the projects that a save for the active project's process changes.
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub process_projects: Vec<String>,
    /// Ids of the projects on the active project's process that such a save does not change: they
    /// have a profile of their own or share one. Projects of unknown process are not among them.
    #[serde(default)]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub process_exceptions: Vec<String>,
    /// Names of the projects that adomap knows, by id. The web extension has only the active one in
    /// `settings`.
    #[serde(default)]
    #[ts(as = "Option<BTreeMap<String, String>>", optional)]
    pub project_names: BTreeMap<String, String>,
    /// The types that a project's settings hide, by project id, to find the projects that a profile
    /// would leave without a level. Projects that hide none are left out.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    #[ts(as = "Option<BTreeMap<String, Vec<String>>>", optional)]
    pub project_hidden_types: BTreeMap<String, Vec<String>>,
    /// Name of the active project's process. Missing while no answer of the server gave it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub process_name: Option<String>,
    pub profiles: Vec<ProfileSummary>,
    pub data: Option<Snapshot>,
    #[ts(type = "number | null")]
    pub fetched_at: Option<u64>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProfileSummary {
    pub id: String,
    pub name: String,
    pub process_template_id: String,
    pub projects: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub current: Option<ProfileVersion>,
    /// The version that the last save with other content replaced.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub previous: Option<ProfileVersion>,
}

/// A saved version of a profile. The desktop app does not store who saved it, or when.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProfileVersion {
    pub profile: Profile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub saved_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub saved_at: Option<u64>,
}

impl From<Profile> for ProfileVersion {
    fn from(profile: Profile) -> Self {
        ProfileVersion {
            profile,
            saved_by: None,
            saved_at: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Refreshed {
    pub data: Snapshot,
    #[ts(type = "number")]
    pub fetched_at: u64,
    #[serde(default)]
    pub profile: Option<Profile>,
    #[serde(default)]
    pub notice: Option<String>,
    /// The project moved to another process, so the settings changed too: read the state again.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub moved: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProfileFill {
    pub profile: Option<Profile>,
    pub notice: Option<String>,
    pub fields: Option<Vec<String>>,
}

/// An empty `token` keeps the stored one.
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

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectInfo {
    pub id: String,
    pub name: String,
    pub process_template_id: String,
    pub process_name: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct TeamInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}
