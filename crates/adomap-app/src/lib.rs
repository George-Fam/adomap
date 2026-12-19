//! adomap-app: the native part of adomap without Tauri, shared by the desktop app (`src-tauri`)
//! and `adomap-cli`. Layers: `domain` (pure), `services` (use cases and the ports they need) and
//! `infra` (Azure DevOps, sign-in, keyring, files), which implements the ports.
//!
//! `domain` lives in `adomap-core` (shared with the web extension) and is re-exported here, so
//! `crate::domain` keeps its place below `services`.
pub mod infra;
pub mod services;

pub use adomap_core::domain;
