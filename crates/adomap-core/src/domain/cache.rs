use serde::{Deserialize, Serialize};

use super::history::HistoryCache;
use super::settings::Target;
use super::work_item::Snapshot;

/// Marker file next to the caches, shared by the app and adomap-cli. Only `sign_in` is used:
/// a number that changes on each sign-in change, holding no credential data.
pub const SIGN_IN_ID: &str = "sign-in";

/// `team` (0.4), `lane_teams` (0.7) and `history` (0.5) use `#[serde(default)]` so older cache files still load.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Cache {
    pub server_url: String,
    pub collection: String,
    pub project: String,
    #[serde(default)]
    pub team: String,
    #[serde(default)]
    pub lane_teams: Vec<String>,
    /// Sign-in marker when this cache was requested; 0 (including older cache files) is valid only when no marker exists.
    #[serde(default)]
    pub sign_in: u64,
    pub fetched_at: u64,
    pub data: Snapshot,
    #[serde(default)]
    pub history: HistoryCache,
}

impl Cache {
    /// Whether this is `target`'s data: the same server, collection, project name and
    /// (trimmed) team and lane teams. Anything else is treated as no cache.
    pub fn is_for(&self, target: &Target) -> bool {
        self.server_url == target.connection.server_url
            && self.collection == target.connection.collection
            && self.project == target.project
            && self.team == target.team.trim()
            && self.lane_teams == target.lane_teams
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::settings::Connection;

    #[test]
    fn a_cache_is_for_one_team() {
        let connection = Connection {
            server_url: "https://tfs.example.com/tfs".into(),
            ..Connection::default()
        };
        let mut target = Target::new(connection, "Atlas");
        let old: Cache = serde_json::from_value(serde_json::json!({
            "server_url": "https://tfs.example.com/tfs",
            "collection": target.connection.collection,
            "project": "Atlas", "fetched_at": 1, "data": Snapshot::default(),
        }))
        .unwrap();
        assert_eq!(old.team, "");
        assert!(old.is_for(&target));
        target.team = " Team A ".into();
        assert!(!old.is_for(&target));
        let team = Cache {
            team: "Team A".into(),
            ..old
        };
        assert!(team.is_for(&target));
        assert!(team.lane_teams.is_empty());
        target.lane_teams = vec!["Team B".into()];
        assert!(!team.is_for(&target));
        let lanes = Cache {
            lane_teams: vec!["Team B".into()],
            ..team
        };
        assert!(lanes.is_for(&target));
    }
}
