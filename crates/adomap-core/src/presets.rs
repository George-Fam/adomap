//! Built-in presets: data files in `crates/adomap-core/presets/`, compiled in. The last fallback.
use crate::domain::profile::Profile;

const FILES: &[&str] = &[
    include_str!("../presets/agile.json"),
    include_str!("../presets/scrum.json"),
    include_str!("../presets/cmmi.json"),
    include_str!("../presets/basic.json"),
];

/// The built-in presets (Agile, Scrum, CMMI, Basic), parsed.
pub fn builtin() -> Vec<Profile> {
    FILES
        .iter()
        .map(|f| serde_json::from_str(f).expect("built-in preset is valid"))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::profile::{ProfileOrigin, PROFILE_FORMAT};

    #[test]
    fn presets_parse_and_every_level_type_has_states() {
        let presets = builtin();
        assert_eq!(presets.len(), FILES.len());
        for p in presets {
            assert_eq!(p.format, PROFILE_FORMAT, "{}", p.name);
            assert!(
                matches!(p.origin, ProfileOrigin::Preset { .. }),
                "{}",
                p.name
            );
            for t in p.levels.iter().flat_map(|l| &l.types) {
                let def = p.types.iter().find(|d| &d.name == t);
                assert!(def.is_some_and(|d| !d.states.is_empty()), "{}: {t}", p.name);
            }
        }
    }
}
