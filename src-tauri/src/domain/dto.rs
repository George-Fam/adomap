//! Types crossing the Tauri IPC boundary. Written in Rust, generated for the page (ts-rs).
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
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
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
