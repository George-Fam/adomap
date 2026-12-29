use std::collections::BTreeMap;

use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;
use ts_rs::TS;

use super::profile::{DependencyLink, Level};
use super::work_item::StateCategory;

/// What a process looks like on the server: what a saved profile keeps as its starting point, and
/// what every reader of a process returns. A part that is `None` was not read, which is not the
/// same as empty. Types and levels hold nothing a team or a person sets.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, TS)]
pub struct ProcessShape {
    /// Enabled types only.
    pub types: Vec<ProcessType>,
    /// Highest first, with the levels a team hides and without the types a team places (bugs).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub levels: Option<Vec<Level>>,
    /// The link types detection found in use between items on the profile's levels, not all that
    /// the server offers: one that is used later still counts as new. They depend on the project,
    /// so one that is missing now is not gone from the process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub dependencies: Option<Vec<DependencyLink>>,
    /// All dependency link types that the server offers, used or not. Items do not tell which of
    /// their links are dependencies. Not compared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub link_types: Option<Vec<DependencyLink>>,
    /// Reference names by `FieldMap` key. No entry: the process has no such field, or the version
    /// that read it did not know the key. `unlisted:<key>`: a field of the profile that the server
    /// did not list at the last review. `declined:process`: the id of the process that the project
    /// moved to, when somebody said that its own profile keeps the old one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub fields: Option<BTreeMap<String, String>>,
    /// By type: states that items used and the process did not list, and somebody was asked about.
    /// Not compared, so a state that the process lists later is new.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub unlisted_states: Option<BTreeMap<String, Vec<String>>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProcessType {
    pub name: String,
    pub states: Vec<ProcessState>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProcessState {
    pub name: String,
    pub category: StateCategory,
    /// Hidden in an inherited process; treated as absent when comparing. A project does not list such a
    /// state, so only a direct read of the process sets it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hidden: Option<bool>,
}

/// A starting point this version cannot read counts as none, so it never makes the profile
/// around it unreadable. Uses `with` instead of `deserialize_with` because ts-rs only
/// supports `with`.
pub(super) mod readable {
    use super::*;

    pub fn serialize<S: Serializer>(shape: &Option<ProcessShape>, s: S) -> Result<S::Ok, S::Error> {
        shape.serialize(s)
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Option<ProcessShape>, D::Error> {
        let value = Option::<Value>::deserialize(d)?;
        Ok(value.and_then(|v| serde_json::from_value(v).ok()))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::domain::profile::Profile;

    fn preset() -> Profile {
        crate::presets::builtin().remove(0)
    }

    #[test]
    fn an_old_profile_has_no_starting_point_and_keeps_its_json() {
        let old = serde_json::to_string(&preset()).unwrap();
        assert!(!old.contains("starting_point"));
        let p: Profile = serde_json::from_str(&old).unwrap();
        assert_eq!(p.starting_point, None);
        assert!(p.levels.iter().all(|l| l.id.is_none()));
        // The same bytes: host cache keys are made from them.
        assert_eq!(serde_json::to_string(&p).unwrap(), old);
    }

    #[test]
    fn a_starting_point_from_a_later_version_never_blocks_the_profile() {
        let mut v = serde_json::to_value(preset()).unwrap();
        let shape = json!({ "types": [{ "name": "A", "states": [], "later": 1 }], "later": {} });
        v["starting_point"] = shape;
        let p: Profile = serde_json::from_value(v.clone()).unwrap();
        assert_eq!(p.starting_point.unwrap().types[0].name, "A");
        let state = json!({ "name": "S", "category": "later" });
        for unreadable in [
            json!({ "types": [{ "name": "A", "states": [state] }] }),
            json!("text"),
            Value::Null,
        ] {
            v["starting_point"] = unreadable;
            let p: Profile = serde_json::from_value(v.clone()).unwrap();
            assert_eq!(p, preset());
        }
    }

    #[test]
    fn a_large_process_stays_small() {
        // 60 types with 15 states each on 10 levels, all with long names.
        let name = |what: &str, n: usize| format!("{what} with a rather long name {n:03}");
        let state =
            |s| json!({ "name": name("State", s), "category": "in_progress", "color": "00AA00" });
        let states: Vec<Value> = (0..15).map(state).collect();
        let types: Vec<Value> = (0..60)
            .map(|t| json!({ "name": name("Type", t), "color": "00AA00", "states": states }))
            .collect();
        let level = |l| {
            let types: Vec<String> = (l * 6..l * 6 + 6).map(|t| name("Type", t)).collect();
            json!({ "name": name("Level", l), "types": types, "id": format!("Custom.{l:036}") })
        };
        let levels: Vec<Value> = (0..10).map(level).collect();
        let mut v = serde_json::to_value(preset()).unwrap();
        v["starting_point"] = json!({ "types": types, "levels": levels });
        v["types"] = json!(types);
        v["levels"] = json!(levels);
        let p: Profile = serde_json::from_value(v).unwrap();
        let start = serde_json::to_string(&p.starting_point).unwrap().len();
        let whole = serde_json::to_string(&p).unwrap().len();
        println!("starting point {start} bytes, profile {whole} bytes");
        assert!(start > 10_000 && start < 80_000 && whole < 200_000);
    }
}
