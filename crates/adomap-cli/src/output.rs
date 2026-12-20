//! The JSON printed by `adomap-cli snapshot` and `adomap-cli history`, read by the MCP package
//! (`adomap-mcp`).
//!
//! Fields use the serde shapes of the core types, the same as the page's generated TypeScript
//! types (`src/api/generated/`: `Snapshot`, `Profile`, `ProjectOverlay`, `ProfileSource`), so
//! the page's models (`buildMap(snapshot, profile)` and the view models) take them as they are.
use serde::Serialize;

use adomap_app::domain::history::HistoryResult;
use adomap_app::domain::profile::Profile;
use adomap_app::domain::settings::{ProfileSource, ProjectOverlay};
use adomap_app::domain::work_item::Snapshot;

/// Version of this JSON shape. Bumped on any change a reader must know about (a field removed,
/// renamed or changing meaning); a new field does not bump it. Readers refuse a format they do
/// not know.
///
/// 2 (0.7): with lane teams (`project.lane_teams`), `snapshot.items` also holds the other teams'
/// items; `WorkItem::teams` says whose they are, and `snapshot.teams` lists the teams, the
/// primary one first. Without lanes the content is format 1's plus the new fields. `history`
/// shares the number and did not change.
pub const FORMAT: u32 = 2;

#[derive(Debug, Serialize)]
pub struct SnapshotOutput<'a> {
    pub format: u32,
    /// Version of the adomap that wrote this.
    pub app_version: &'static str,
    pub project: ProjectRef<'a>,
    /// The project's process profile: levels, types and states, links, fields, blocked states
    /// and dependency types.
    pub profile: &'a Profile,
    pub profile_source: ProfileSource,
    /// What only this project adds to the profile (WIQL filter, area path, hidden types and
    /// states). Already applied to the query, so to `snapshot`.
    pub overlay: &'a ProjectOverlay,
    /// Unix seconds of the fetch `snapshot` comes from.
    pub fetched_at: u64,
    /// Whether this run fetched `snapshot` (`--refresh`); false: from the cache.
    pub refreshed: bool,
    pub snapshot: &'a Snapshot,
}

/// `adomap-cli history`: the app's `HistoryResult` (`snapshots`, `future`, `warnings`, the
/// shape of the generated TypeScript type), with the same header as `snapshot`.
#[derive(Debug, Serialize)]
pub struct HistoryOutput<'a> {
    /// `FORMAT`: one version for both commands' shapes.
    pub format: u32,
    pub app_version: &'static str,
    pub project: ProjectRef<'a>,
    #[serde(flatten)]
    pub result: &'a HistoryResult,
}

#[derive(Debug, Serialize)]
pub struct ProjectRef<'a> {
    /// The project's GUID, or a provisional `local-…` id while it is unknown: until the app
    /// learns it, a `--refresh` learns it for its own run only.
    pub id: &'a str,
    pub name: &'a str,
    /// The team detection reads; empty for the project's default team.
    pub team: &'a str,
    /// The lane teams fetched with `team`, in order; empty for none.
    pub lane_teams: &'a [String],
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
            },
            profile: &profile,
            profile_source: ProfileSource::Pinned,
            overlay: &overlay,
            fetched_at: 1,
            refreshed: false,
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
                "snapshot"
            ]
        );
        assert_eq!(v["format"], 2);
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
