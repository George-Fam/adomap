//! Types crossing the Tauri IPC boundary. Written in Rust, generated for the page (ts-rs).
use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::profile::Profile;
use super::settings::{AuthKind, Settings, Theme};
use super::work_item::Snapshot;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AppSnapshot {
    /// `None` on first launch: the page opens the settings dialog.
    pub settings: Option<Settings>,
    pub has_token: bool,
    /// Saved process profile; `None` until detected or loaded from a preset.
    pub profile: Option<Profile>,
    pub data: Option<Snapshot>,
    /// Unix seconds of the last successful fetch.
    #[ts(type = "number | null")]
    pub fetched_at: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Refreshed {
    pub data: Snapshot,
    #[ts(type = "number")]
    pub fetched_at: u64,
}

/// What the settings dialog submits. An empty `token` keeps the stored one.
#[derive(Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct SettingsForm {
    pub server_url: String,
    pub collection: String,
    pub project: String,
    pub auth: AuthKind,
    pub api_version: String,
    pub allow_http: bool,
    pub ca_cert_path: String,
    pub theme: Theme,
    pub token: String,
}

// Written by hand so the token is never printed (same as `Secret`).
impl fmt::Debug for SettingsForm {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SettingsForm")
            .field("server_url", &self.server_url)
            .field("collection", &self.collection)
            .field("project", &self.project)
            .field("auth", &self.auth)
            .field("api_version", &self.api_version)
            .field("allow_http", &self.allow_http)
            .field("ca_cert_path", &self.ca_cert_path)
            .field("theme", &self.theme)
            .field("token", &"<redacted>")
            .finish()
    }
}
