//! Reuses the core serde shapes directly so `adomap-mcp` and the page's generated TypeScript
//! models accept the JSON as-is.
use std::collections::BTreeMap;

use serde::Serialize;

use adomap_app::domain::history::HistoryResult;
use adomap_app::domain::profile::Profile;
use adomap_app::domain::settings::{PaceUnit, ProfileSource, ProjectOverlay};
use adomap_app::domain::work_item::Snapshot;

// Bumped only on breaking JSON changes (removed, renamed or re-meaning fields), not on new
// fields; readers refuse unknown versions. Shared by snapshot and history.
/// Format 2 includes lane teams' items in `snapshot.items` (attributed via `WorkItem::teams`),
/// with `snapshot.teams` listing the primary team first.
/// Format 3 also includes link-only items in `snapshot.items` (types hidden in the profile, or
/// on no level and not a dependency type). Readers must leave them out of counts; bumping the
/// format ensures an older `adomap-mcp` refuses the output instead of counting them.
pub const FORMAT: u32 = 3;

#[derive(Debug, Serialize)]
pub struct SnapshotOutput<'a> {
    pub format: u32,
    pub app_version: &'static str,
    pub project: ProjectRef<'a>,
    pub profile: &'a Profile,
    pub profile_source: ProfileSource,
    /// Already applied to `snapshot`; consumers should not reapply it.
    pub overlay: &'a ProjectOverlay,
    pub fetched_at: u64,
    pub refreshed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sign_in: Option<u64>,
    pub snapshot: &'a Snapshot,
}

#[derive(Debug, Serialize)]
pub struct HistoryOutput<'a> {
    pub format: u32,
    pub app_version: &'static str,
    pub project: ProjectRef<'a>,
    #[serde(flatten)]
    pub result: &'a HistoryResult,
}

#[derive(Debug, Serialize)]
pub struct ProjectRef<'a> {
    pub id: &'a str,
    pub name: &'a str,
    pub team: &'a str,
    pub lane_teams: &'a [String],
    pub team_units: &'a BTreeMap<String, PaceUnit>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn json_shape() {
        let profile: Profile = adomap_core::presets::builtin().remove(0);
        let overlay = ProjectOverlay::default();
        let snapshot = Snapshot::default();
        let out = SnapshotOutput {
            format: FORMAT,
            app_version: "0.0.0",
            project: ProjectRef {
                id: "local-demo",
                name: "Demo",
                team: "",
                lane_teams: &[],
                team_units: &BTreeMap::new(),
            },
            profile: &profile,
            profile_source: ProfileSource::Pinned,
            overlay: &overlay,
            fetched_at: 1,
            refreshed: false,
            sign_in: Some(1),
            snapshot: &snapshot,
        };
        let v = serde_json::to_value(&out).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "app_version",
                "fetched_at",
                "format",
                "overlay",
                "profile",
                "profile_source",
                "project",
                "refreshed",
                "sign_in",
                "snapshot"
            ]
        );
        assert_eq!(v["format"], 3);
        assert_eq!(v["project"]["lane_teams"], serde_json::json!([]));
        assert_eq!(v["project"]["id"], "local-demo");
        assert_eq!(v["profile_source"], "pinned");
        assert!(v["snapshot"]["items"].is_array());
        assert!(v["profile"]["levels"].is_array());
        assert!(v["overlay"]["hidden_states"].is_array());
    }

    #[test]
    fn history_shape() {
        let result = HistoryResult::default();
        let out = HistoryOutput {
            format: FORMAT,
            app_version: "0.0.0",
            project: ProjectRef {
                id: "local-demo",
                name: "Demo",
                team: "",
                lane_teams: &[],
                team_units: &BTreeMap::new(),
            },
            result: &result,
        };
        let v = serde_json::to_value(&out).unwrap();
        let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(|k| k.as_str()).collect();
        keys.sort_unstable();
        assert_eq!(
            keys,
            [
                "app_version",
                "format",
                "future",
                "project",
                "snapshots",
                "warnings"
            ]
        );
    }
}
