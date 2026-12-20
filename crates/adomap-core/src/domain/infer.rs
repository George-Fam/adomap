//! Level inference from the data (wave 1, `discovery` worker). Pure functions, no I/O.
//! Used when the server gives no backlog configuration or type categories, and to cross-check
//! detected levels against actual parent links.
use std::collections::{BTreeMap, BTreeSet};

use super::profile::{DetectionNote, Level, NoteKind, NoteSeverity, NoteTarget};

/// One parent link seen in the data, by type name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParentPair {
    pub child_type: String,
    pub parent_type: String,
}

/// How many examples a warning lists before "and N more".
const MAX_EXAMPLES: usize = 5;

/// Orders types into levels, top-down, from the parent links seen. Types in a cycle or with
/// conflicting evidence are reported by `check_levels`, not dropped silently.
///
/// Each pair counts as one link. Links from a type to itself are ignored for ordering. When
/// types point at each other, the direction with more links wins; remaining cycles are broken by
/// dropping their weakest edge. A type's level is the longest parent chain above it, so a link
/// that skips a level does not pull its child up.
pub fn infer_levels(pairs: &[ParentPair]) -> Vec<Level> {
    let mut nodes: BTreeSet<&str> = BTreeSet::new();
    let mut counts: BTreeMap<(&str, &str), usize> = BTreeMap::new();
    for p in pairs {
        let (c, par) = (p.child_type.as_str(), p.parent_type.as_str());
        nodes.insert(c);
        nodes.insert(par);
        if c != par {
            *counts.entry((c, par)).or_default() += 1;
        }
    }

    // Two-way evidence: keep the majority direction (a tie keeps neither).
    let mut edges: BTreeMap<(&str, &str), usize> = counts
        .iter()
        .filter(|(&(c, p), &n)| n > counts.get(&(p, c)).copied().unwrap_or(0))
        .map(|(&k, &n)| (k, n))
        .collect();

    // Longer cycles: drop the weakest edge on a cycle until none is left.
    while let Some(edge) = edges
        .iter()
        .filter(|(&(c, p), _)| reaches(&edges, p, c))
        .min_by_key(|(&k, &n)| (n, k))
        .map(|(&k, _)| k)
    {
        edges.remove(&edge);
    }

    let mut depth: BTreeMap<&str, usize> = nodes.iter().map(|&n| (n, 0)).collect();
    // Acyclic now: relax in topological order (parents first), Kahn style.
    let mut pending: BTreeMap<&str, usize> = nodes.iter().map(|&n| (n, 0)).collect();
    for &(c, _) in edges.keys() {
        *pending.get_mut(c).expect("node") += 1;
    }
    let mut ready: Vec<&str> = pending
        .iter()
        .filter(|(_, &n)| n == 0)
        .map(|(&k, _)| k)
        .collect();
    while let Some(parent) = ready.pop() {
        let d = depth[parent];
        for &(c, _) in edges.keys().filter(|(_, p)| *p == parent) {
            let dc = depth.get_mut(c).expect("node");
            *dc = (*dc).max(d + 1);
            let left = pending.get_mut(c).expect("node");
            *left -= 1;
            if *left == 0 {
                ready.push(c);
            }
        }
    }

    let mut by_depth: BTreeMap<usize, Vec<String>> = BTreeMap::new();
    for (n, d) in depth {
        by_depth.entry(d).or_default().push(n.to_string());
    }
    by_depth
        .into_values()
        .map(|types| Level {
            name: types.join(" / "),
            types,
        })
        .collect()
}

/// Whether `to` can be reached from `from` by following child -> parent edges.
fn reaches(edges: &BTreeMap<(&str, &str), usize>, from: &str, to: &str) -> bool {
    let mut seen = BTreeSet::new();
    let mut stack = vec![from];
    while let Some(n) = stack.pop() {
        if n == to {
            return true;
        }
        if seen.insert(n) {
            stack.extend(edges.keys().filter(|(c, _)| *c == n).map(|&(_, p)| p));
        }
    }
    false
}

/// Mismatches between `levels` and the data: a child at the same level as or above its parent,
/// a skipped level, a type in the data but in no level. One warning per kind of mismatch.
pub fn check_levels(levels: &[Level], pairs: &[ParentPair]) -> Vec<DetectionNote> {
    let level_of = |t: &str| levels.iter().position(|l| l.types.iter().any(|x| x == t));
    let mut inverted: BTreeMap<(&str, &str), usize> = BTreeMap::new();
    let mut skipped: BTreeMap<(&str, &str), usize> = BTreeMap::new();
    let mut outside: BTreeMap<&str, usize> = BTreeMap::new();
    for p in pairs {
        let (c, par) = (p.child_type.as_str(), p.parent_type.as_str());
        match (level_of(c), level_of(par)) {
            (Some(lc), Some(lp)) if lc <= lp => *inverted.entry((c, par)).or_default() += 1,
            (Some(lc), Some(lp)) if lc > lp + 1 => *skipped.entry((c, par)).or_default() += 1,
            (Some(_), Some(_)) => {}
            (lc, lp) => {
                if lc.is_none() {
                    *outside.entry(c).or_default() += 1;
                }
                if lp.is_none() && par != c {
                    *outside.entry(par).or_default() += 1;
                }
            }
        }
    }

    let mut notes = Vec::new();
    let pair_list = |m: &BTreeMap<(&str, &str), usize>| {
        examples(m.iter().map(|(&(c, p), &n)| (format!("{c} under {p}"), n)))
    };
    if !inverted.is_empty() {
        notes.push(warning(
            NoteTarget::Levels,
            format!(
                "{} parent link(s) put a child at the same level as or above its parent: {}.",
                inverted.values().sum::<usize>(),
                pair_list(&inverted)
            ),
        ));
    }
    if !skipped.is_empty() {
        notes.push(warning(
            NoteTarget::Levels,
            format!(
                "{} parent link(s) skip a level: {}.",
                skipped.values().sum::<usize>(),
                pair_list(&skipped)
            ),
        ));
    }
    if !outside.is_empty() {
        notes.push(warning(
            NoteTarget::Levels,
            format!(
                "Types in parent links but in no level: {}.",
                examples(outside.iter().map(|(&t, &n)| (t.to_string(), n)))
            ),
        ));
    }
    notes
}

fn examples(items: impl Iterator<Item = (String, usize)>) -> String {
    let all: Vec<String> = items
        .map(|(what, n)| format!("{what} ({n} link{})", if n == 1 { "" } else { "s" }))
        .collect();
    let mut text = all
        .iter()
        .take(MAX_EXAMPLES)
        .cloned()
        .collect::<Vec<_>>()
        .join(", ");
    if all.len() > MAX_EXAMPLES {
        text.push_str(&format!(" and {} more", all.len() - MAX_EXAMPLES));
    }
    text
}

fn warning(target: NoteTarget, message: String) -> DetectionNote {
    DetectionNote {
        severity: NoteSeverity::Warning,
        kind: NoteKind::Warning,
        message,
        targets: vec![target],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pairs(list: &[(&str, &str, usize)]) -> Vec<ParentPair> {
        list.iter()
            .flat_map(|&(c, p, n)| {
                std::iter::repeat_n(
                    ParentPair {
                        child_type: c.into(),
                        parent_type: p.into(),
                    },
                    n,
                )
            })
            .collect()
    }

    fn types(levels: &[Level]) -> Vec<Vec<&str>> {
        levels
            .iter()
            .map(|l| l.types.iter().map(String::as_str).collect())
            .collect()
    }

    #[test]
    fn infer_orders_by_longest_chain_so_a_skip_does_not_pull_up() {
        // Gamma once directly under Alpha (a skipped level), usually under Beta.
        let p = pairs(&[
            ("Beta", "Alpha", 3),
            ("Gamma", "Beta", 4),
            ("Gamma", "Alpha", 1),
            ("Delta", "Beta", 2),
            ("Leaf", "Gamma", 2),
            ("Leaf", "Leaf", 1),
        ]);
        let levels = infer_levels(&p);
        assert_eq!(
            types(&levels),
            vec![
                vec!["Alpha"],
                vec!["Beta"],
                vec!["Delta", "Gamma"],
                vec!["Leaf"]
            ]
        );
        assert_eq!(levels[2].name, "Delta / Gamma");
        let notes = check_levels(&levels, &p);
        assert_eq!(notes.len(), 2, "{notes:?}");
        assert!(notes[0].message.contains("Leaf under Leaf (1 link)"));
        assert!(notes[1]
            .message
            .contains("skip a level: Gamma under Alpha (1 link)"));
    }

    #[test]
    fn infer_breaks_cycles_by_majority_and_check_reports_them() {
        let p = pairs(&[
            ("Beta", "Alpha", 5),
            ("Alpha", "Beta", 1),
            ("Gamma", "Beta", 3),
            ("Alpha", "Gamma", 1),
        ]);
        let levels = infer_levels(&p);
        assert_eq!(
            types(&levels),
            vec![vec!["Alpha"], vec!["Beta"], vec!["Gamma"]]
        );
        let notes = check_levels(&levels, &p);
        assert_eq!(notes.len(), 1, "{notes:?}");
        assert_eq!(notes[0].severity, NoteSeverity::Warning);
        assert!(notes[0].message.starts_with("2 parent link(s)"));
        assert!(notes[0].message.contains("Alpha under Beta (1 link)"));
        assert!(notes[0].message.contains("Alpha under Gamma (1 link)"));
    }

    #[test]
    fn check_reports_types_in_no_level() {
        let levels = vec![
            Level {
                name: "Tops".into(),
                types: vec!["Alpha".into()],
            },
            Level {
                name: "Mids".into(),
                types: vec!["Beta".into()],
            },
        ];
        let p = pairs(&[("Beta", "Alpha", 2), ("Orphan", "Beta", 2)]);
        let notes = check_levels(&levels, &p);
        assert_eq!(notes.len(), 1);
        assert_eq!(
            notes[0].message,
            "Types in parent links but in no level: Orphan (2 links)."
        );
        assert!(check_levels(&levels, &pairs(&[("Beta", "Alpha", 1)])).is_empty());
        assert!(infer_levels(&[]).is_empty());
    }
}
