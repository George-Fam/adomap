//! adomap-wasm: `adomap-core` for the web extension, over the browser `fetch` API.
//!
//! - `transport`: the core `Transport` over a `Backend` (allowlist, Bearer token with one
//!   retry on 401, `api-version` probe, status mapping, redaction). Browser-independent.
//! - `api`: the entry points as JSON in, JSON out, over any `Backend`. Browser-independent.
//! - `browser` (`wasm32` only): the `fetch` backend and the `wasm-bindgen` exports
//!   `list_presets`, `validate_profile`, `detect_profile`, `fetch_snapshot`, `list_projects`,
//!   `list_teams`, and the profile rules `resolve_profiles`, `prepare_save`, `fill_defaults`,
//!   `adopt_profiles` and `check_delete`.
//!
//! The browser code is `wasm32` only because `JsFuture` is `!Send`, and the core `Transport`
//! needs `Send` futures on native targets. Everything else is unit-tested natively.
pub mod api;
#[cfg(target_arch = "wasm32")]
mod browser;
pub mod transport;
