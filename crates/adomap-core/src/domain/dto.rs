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
