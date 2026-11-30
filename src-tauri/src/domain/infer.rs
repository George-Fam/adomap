//! Level inference from the data (wave 1, `discovery` worker). Pure functions, no I/O.
//! Used when the server gives no backlog configuration or type categories, and to cross-check
//! detected levels against actual parent links.
use super::profile::{DetectionNote, Level};

/// One parent link seen in the data, by type name.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ParentPair {
    pub child_type: String,
    pub parent_type: String,
}

/// Orders types into levels, top-down, from the parent links seen. Types in a cycle or with
/// conflicting evidence are reported by `check_levels`, not dropped silently.
pub fn infer_levels(_pairs: &[ParentPair]) -> Vec<Level> {
    unimplemented!("wave 1: discovery worker")
}

/// Mismatches between `levels` and the data: a child at the same level as or above its parent,
/// a skipped level, a type in the data but in no level. One warning per kind of mismatch.
pub fn check_levels(_levels: &[Level], _pairs: &[ParentPair]) -> Vec<DetectionNote> {
    unimplemented!("wave 1: discovery worker")
}
