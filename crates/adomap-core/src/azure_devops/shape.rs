//! The parts of a `ProcessShape` as a project shows its process.
use std::collections::{BTreeMap, BTreeSet};

use crate::domain::process::{ProcessState, ProcessType};
use crate::domain::profile::{FieldMap, Level, TypeDef};

use super::discovery::parse_category;
use super::wire;

/// A type with a state of unknown category gets no states, which counts as not read: the
/// profile's default category is a guess and would later look like a change of the process.
///
/// `mapped`: unless the process is known to be inherited, because a type's own category can be
/// wrong with the XML process model (seen on Server 25H2). A state that the mapping leaves out is
/// not listed here.
pub(super) fn types(
    types: &[TypeDef],
    uncategorised: &BTreeMap<String, BTreeSet<String>>,
    mapped: Option<&[wire::TypeMappedStates]>,
) -> Vec<ProcessType> {
    let is_read = |t: &str, s: &str| match mapped {
        None => uncategorised.get(t).is_none_or(BTreeSet::is_empty),
        Some(all) => all
            .iter()
            .filter(|m| m.work_item_type_name == t)
            .filter_map(|m| m.states.get(s))
            .any(|category| parse_category(category).is_some()),
    };
    types
        .iter()
        .map(|t| ProcessType {
            name: t.name.clone(),
            states: t
                .states
                .iter()
                .filter(|s| is_read(&t.name, &s.name))
                .map(|s| ProcessState {
                    name: s.name.clone(),
                    category: s.category,
                    hidden: None,
                })
                .collect(),
        })
        .collect()
}

/// Portfolio backlogs by rank (highest first), then requirements, then tasks.
pub(super) fn backlogs(cfg: &wire::BacklogConfiguration) -> Vec<&wire::BacklogLevel> {
    let mut portfolio: Vec<&wire::BacklogLevel> = cfg.portfolio_backlogs.iter().collect();
    portfolio.sort_by_key(|b| std::cmp::Reverse(b.rank));
    portfolio
        .into_iter()
        .chain(cfg.requirement_backlog.as_ref())
        .chain(cfg.task_backlog.as_ref())
        .collect()
}

/// `cfg`: read without a team. Unlike the profile's levels, these keep the hidden backlogs and
/// those without an enabled type.
pub(super) fn levels(cfg: &wire::BacklogConfiguration, known: &BTreeSet<String>) -> Vec<Level> {
    let mut used = BTreeSet::new();
    backlogs(cfg)
        .into_iter()
        .map(|b| Level {
            name: b.name.clone(),
            types: b
                .work_item_types
                .iter()
                .filter(|t| known.contains(&t.name) && used.insert(&t.name))
                .map(|t| t.name.clone())
                .collect(),
            id: b.id.clone(),
        })
        .collect()
}

/// The optional fields detection looks for on the server. The others are set by a person or come
/// from a preset.
pub(super) fn fields(f: &FieldMap) -> BTreeMap<String, String> {
    [
        ("priority", &f.priority),
        ("points", &f.points),
        ("blocked_flag", &f.blocked_flag),
        ("changed_date", &f.changed_date),
        ("state_change_date", &f.state_change_date),
        ("activated_date", &f.activated_date),
        ("closed_date", &f.closed_date),
        ("target_date", &f.target_date),
        ("backlog_rank", &f.backlog_rank),
    ]
    .into_iter()
    .filter_map(|(key, name)| Some((key.to_string(), name.clone()?)))
    .collect()
}
