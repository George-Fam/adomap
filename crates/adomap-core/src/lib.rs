//! adomap core: the code the native side (`adomap-app`, used by the desktop app and
//! `adomap-cli`) and the web extension (`adomap-wasm`) share. No I/O of its own: the host
//! supplies a `Transport` and the clock.
//!
//! - `domain`: pure types and rules.
//! - `presets`: the built-in process profiles (data files, compiled in).
//! - `azure_devops`: REST logic over a `Transport`, and the request rules every transport
//!   applies (read-only allowlist, `api-version` probe, status mapping, redaction).
pub mod azure_devops;
pub(crate) mod civil;
pub mod domain;
pub mod presets;

/// Locks `m`, recovering the inner value if a thread panicked while holding it.
pub fn lock_unpoisoned<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}
