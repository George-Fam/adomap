use serde::{Deserialize, Serialize};

use super::history::HistoryCache;
use super::settings::Target;
use super::work_item::Snapshot;

/// Last valid data of one project (the desktop keeps `cache/<project id>.json`), with the
/// server, collection, project name and team it came from, so a settings change invalidates
/// it. Not exported to the page. `team` was added in 0.4 and `history` in 0.5, both with a
/// default, so older files read.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Cache {
    pub server_url: String,
    pub collection: String,
    pub project: String,
    /// Team the data was fetched for, trimmed. Empty: the whole project (and every cache
    /// written before a team scoped the fetch).
    #[serde(default)]
    pub team: String,
    /// Lane teams fetched with `team` (`Target::lane_teams`). Empty: none (and every cache
    /// written before 0.7).
    #[serde(default)]
    pub lane_teams: Vec<String>,
    pub fetched_at: u64,
    pub data: Snapshot,
    /// Past history snapshots of the same target, profile and overlay (`HistoryCache`): a
    /// refresh keeps them, a dropped cache drops them.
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
        // A cache written before teams scoped the fetch has no team: the whole project.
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
        // Lanes are part of the key; a cache written before them has none.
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
