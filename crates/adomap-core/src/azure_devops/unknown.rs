//! What loaded items use and the profile does not know. Sends no request.
use std::collections::{HashMap, HashSet};

use crate::domain::profile::{DependencyLink, Profile};
use crate::domain::settings::ProjectOverlay;
use crate::domain::work_item::{UnknownLink, UnknownState, UnknownUse, WorkItem};
use crate::presets;

use super::fetch::{target_id, visible_types};
use super::wire::WorkItem as WireItem;

pub(super) fn unknown_use(
    profile: &Profile,
    overlay: &ProjectOverlay,
    items: &[WorkItem],
    wire: &[WireItem],
) -> UnknownUse {
    let types: HashSet<&str> = visible_types(profile, overlay).into_iter().collect();
    let shown = || {
        items
            .iter()
            .filter(|i| types.contains(i.item_type.as_str()))
    };
    UnknownUse {
        links: links(profile, &shown().map(|i| i.id).collect(), wire),
        states: states(profile, shown()),
    }
}

/// Names are compared exactly, as when a state gets its category: "Doing" is not "doing".
fn states<'a>(profile: &Profile, items: impl Iterator<Item = &'a WorkItem>) -> Vec<UnknownState> {
    let known: HashSet<(&str, &str)> = profile
        .types
        .iter()
        .flat_map(|t| t.states.iter().map(|s| (t.name.as_str(), s.name.as_str())))
        .collect();
    let mut used: HashMap<(&str, &str), u32> = HashMap::new();
    for i in items {
        let key = (i.item_type.as_str(), i.state.as_str());
        if !i.state.is_empty() && !known.contains(&key) {
            *used.entry(key).or_default() += 1;
        }
    }
    let asked = profile.starting_point.iter();
    let unlisted = asked.flat_map(|s| s.unlisted_states.iter().flatten());
    let unlisted = unlisted.flat_map(|(t, states)| states.iter().map(|s| (t.as_str(), s.as_str())));
    let start = profile.starting_point.iter().flat_map(|s| &s.types);
    let reviewed: HashSet<(&str, &str)> = start
        .flat_map(|t| t.states.iter().map(|s| (t.name.as_str(), s)))
        .filter(|(_, s)| s.hidden != Some(true))
        .map(|(t, s)| (t, s.name.as_str()))
        .chain(unlisted)
        .collect();
    let mut out: Vec<UnknownState> = used
        .into_iter()
        .map(|(key, items)| UnknownState {
            item_type: key.0.to_string(),
            state: key.1.to_string(),
            items,
            reviewed: reviewed.contains(&key),
        })
        .collect();
    out.sort_by(|a, b| {
        let name = |u: &UnknownState| (u.item_type.clone(), u.state.clone());
        b.items.cmp(&a.items).then_with(|| name(a).cmp(&name(b)))
    });
    out
}

/// Relations do not tell which link types are dependencies. The starting point has those of the
/// server; for an older one, the presets have the usual ones. As in detection, both ends have to be
/// shown: a link to an item that is not loaded can be one to a test case.
fn links(profile: &Profile, shown: &HashSet<u32>, wire: &[WireItem]) -> Vec<UnknownLink> {
    let is = |a: &DependencyLink, b: &DependencyLink| {
        [&a.forward, &a.reverse].contains(&&b.forward)
            || [&a.forward, &a.reverse].contains(&&b.reverse)
    };
    let has = |list: &[DependencyLink], d: &DependencyLink| list.iter().any(|x| is(x, d));
    let start = profile.starting_point.as_ref();
    let mut unknown: Vec<DependencyLink> = Vec::new();
    let offered = start.and_then(|s| s.link_types.clone()).unwrap_or_default();
    let usual = presets::builtin()
        .into_iter()
        .flat_map(|p| p.links.dependencies);
    for d in offered.into_iter().chain(usual) {
        if !has(&profile.links.dependencies, &d) && !has(&unknown, &d) {
            unknown.push(d);
        }
    }
    let ends = unknown.iter().enumerate();
    let by_name: HashMap<&str, usize> = ends
        .flat_map(|(n, d)| [(d.forward.as_str(), n), (d.reverse.as_str(), n)])
        .collect();
    let mut used = vec![0u32; unknown.len()];
    for w in wire.iter().filter(|w| shown.contains(&w.id)) {
        let mut found: Vec<usize> = Vec::new();
        for r in &w.relations {
            let Some(&n) = by_name.get(r.rel.as_str()) else {
                continue;
            };
            let other = target_id(&r.url).filter(|id| *id != w.id && shown.contains(id));
            if other.is_some() && !found.contains(&n) {
                found.push(n);
                used[n] += 1;
            }
        }
    }
    let asked = start.and_then(|s| s.dependencies.as_deref()).unwrap_or(&[]);
    let mut out: Vec<UnknownLink> = unknown
        .into_iter()
        .zip(used)
        .filter(|(_, items)| *items > 0)
        .map(|(link, items)| UnknownLink {
            reviewed: has(asked, &link),
            link,
            items,
        })
        .collect();
    out.sort_by(|a, b| {
        let name = |u: &UnknownLink| u.link.forward.clone();
        b.items.cmp(&a.items).then_with(|| name(a).cmp(&name(b)))
    });
    out
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::azure_devops::fetch::map_items;
    use crate::domain::process::{ProcessShape, ProcessState, ProcessType};
    use crate::domain::profile::{Level, StateDef, TypeDef};
    use crate::domain::settings::{Connection, Target};
    use crate::domain::work_item::StateCategory;

    fn pair(name: &str) -> DependencyLink {
        DependencyLink {
            forward: format!("{name}.Ahead"),
            reverse: format!("{name}.Back"),
        }
    }

    // Story and Epic are shown, Task is hidden, Note is on no level.
    fn profile() -> Profile {
        let mut p = presets::builtin().remove(0);
        let state = |name: &str| StateDef {
            name: name.into(),
            category: StateCategory::Completed,
            color: String::new(),
        };
        let types = ["Epic", "Story", "Task", "Note"];
        p.types = types
            .iter()
            .map(|name| TypeDef {
                name: name.to_string(),
                color: String::new(),
                states: vec![state("Done"), state("Doing")],
            })
            .collect();
        p.levels = types[..3]
            .iter()
            .map(|name| Level {
                name: format!("{name} level"),
                types: vec![name.to_string()],
                id: None,
            })
            .collect();
        p.hidden_types = vec!["Task".into()];
        p.hidden_states = vec!["Parked".into()];
        p.links.dependencies = vec![pair("Known")];
        p
    }

    fn item(p: &Profile, id: u32, kind: &str, state: &str, links: &[(&str, u32)]) -> WireItem {
        let relations: Vec<Value> = links
            .iter()
            .map(|(rel, to)| json!({ "rel": rel, "url": format!("https://ado.example.com/_apis/wit/workItems/{to}") }))
            .collect();
        let f = &p.fields;
        let fields = json!({ &f.item_type: kind, &f.state: state });
        serde_json::from_value(json!({ "id": id, "fields": fields, "relations": relations }))
            .unwrap()
    }

    fn found(p: &Profile, overlay: &ProjectOverlay, wire: &[WireItem]) -> Value {
        let target = Target::new(Connection::default(), "Demo");
        let (items, _, _) = map_items(&target, p, overlay, wire);
        let use_ = unknown_use(p, overlay, &items, wire);
        for s in &use_.states {
            let mut same = items
                .iter()
                .filter(|i| i.state == s.state && i.item_type == s.item_type);
            assert!(same.all(|i| i.state_category == StateCategory::Proposed));
        }
        json!({
            "links": use_.links.iter().map(|l| json!([l.link.forward, l.items, l.reviewed])).collect::<Vec<_>>(),
            "states": use_.states.iter().map(|s| json!([s.item_type, s.state, s.items, s.reviewed])).collect::<Vec<_>>(),
        })
    }

    #[test]
    fn states_are_compared_exactly_and_by_type() {
        let mut p = profile();
        let none = ProjectOverlay::default();
        let wire = |p: &Profile| {
            [
                (1, "Story", "Done"),
                (2, "Story", "doing"),
                (3, "Story", "Waiting"),
                (4, "Epic", "Waiting"),
                (5, "Story", "Waiting"),
                // Hidden state, hidden type, on no level, no state.
                (6, "Story", "Parked"),
                (7, "Task", "Waiting"),
                (8, "Note", "Waiting"),
                (9, "Story", ""),
            ]
            .map(|(id, kind, state)| item(p, id, kind, state, &[]))
        };
        let states = |p: &Profile, o: &ProjectOverlay| found(p, o, &wire(p))["states"].clone();
        let all = json!([
            ["Story", "Waiting", 2, false],
            ["Epic", "Waiting", 1, false],
            ["Story", "doing", 1, false]
        ]);
        assert_eq!(states(&p, &none), all);

        // Somebody left it out, or never saw it because the process hides it.
        let state = |name: &str, hidden| ProcessState {
            name: name.into(),
            category: StateCategory::InProgress,
            hidden,
        };
        p.starting_point = Some(ProcessShape {
            types: vec![ProcessType {
                name: "Story".into(),
                states: vec![state("Waiting", None), state("doing", Some(true))],
            }],
            ..ProcessShape::default()
        });
        let project = ProjectOverlay {
            hidden_types: vec!["Epic".into()],
            ..none
        };
        let rest = json!([["Story", "Waiting", 2, true], ["Story", "doing", 1, false]]);
        assert_eq!(states(&p, &project), rest);

        // Somebody was asked about it, although the process does not list it.
        let start = p.starting_point.as_mut().unwrap();
        start.unlisted_states = Some([("Story".into(), vec!["doing".into()])].into());
        assert_eq!(states(&p, &project)[1], json!(["Story", "doing", 1, true]));
    }

    #[test]
    fn links_count_items_with_both_ends_shown() {
        let mut p = profile();
        let usual = presets::builtin().remove(0).links.dependencies.remove(0);
        let wire = |p: &Profile| {
            [
                item(
                    p,
                    1,
                    "Story",
                    "Done",
                    &[("New.Ahead", 2), ("New.Ahead", 3), ("Known.Ahead", 2)],
                ),
                item(
                    p,
                    2,
                    "Story",
                    "Done",
                    &[("New.Back", 1), (&usual.forward, 3)],
                ),
                item(
                    p,
                    3,
                    "Epic",
                    "Done",
                    &[("New.Back", 1), (&usual.reverse, 2), ("Related", 1)],
                ),
                // To a hidden item, to one that is not loaded, and to itself.
                item(
                    p,
                    4,
                    "Story",
                    "Done",
                    &[("New.Ahead", 5), ("New.Ahead", 99), ("New.Ahead", 4)],
                ),
                item(p, 5, "Task", "Done", &[("New.Back", 4)]),
            ]
        };
        let none = ProjectOverlay::default();
        let links = |p: &Profile| found(p, &none, &wire(p))["links"].clone();
        // An old profile: only the link types of the presets are known to be dependencies.
        assert_eq!(links(&p), json!([[usual.forward, 2, false]]));

        p.starting_point = Some(ProcessShape {
            link_types: Some(vec![pair("Known"), pair("New"), pair("Unused")]),
            dependencies: Some(vec![usual.clone()]),
            ..ProcessShape::default()
        });
        let both = json!([["New.Ahead", 3, false], [usual.forward, 2, true]]);
        assert_eq!(links(&p), both);

        // A person can enter a link type the other way round.
        p.links.dependencies.push(DependencyLink {
            forward: "New.Back".into(),
            reverse: "New.Ahead".into(),
        });
        assert_eq!(links(&p), json!([[usual.forward, 2, true]]));
    }
}
