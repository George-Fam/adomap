pub mod api;
// `JsFuture` is `!Send`, while the core `Transport` requires `Send` futures on native targets.
#[cfg(target_arch = "wasm32")]
mod browser;
pub mod transport;
