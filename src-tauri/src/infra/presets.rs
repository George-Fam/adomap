//! Built-in presets, compiled into `adomap-core` (`crates/adomap-core/presets/`). The last fallback.
use crate::domain::profile::Profile;
use crate::services::ports::PresetCatalog;

#[derive(Clone, Default)]
pub struct BuiltinPresets;

impl PresetCatalog for BuiltinPresets {
    fn presets(&self) -> Vec<Profile> {
        adomap_core::presets::builtin()
    }
}
