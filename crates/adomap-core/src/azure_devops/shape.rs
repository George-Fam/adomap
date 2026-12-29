//! The parts of a `ProcessShape` as a project shows its process.
use std::collections::{BTreeMap, BTreeSet};

use crate::domain::process::{ProcessState, ProcessType};
use crate::domain::profile::{FieldMap, Level, TypeDef};

use super::wire;

pub(super) fn types(types: &[TypeDef]) -> Vec<ProcessType> {
    types
        .iter()
        .map(|t| ProcessType {
            name: t.name.clone(),
            states: t
                .states
                .iter()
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
