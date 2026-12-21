//! Shared OS-free core (no own I/O); the host supplies a `Transport` and the clock.
pub mod azure_devops;
pub(crate) mod civil;
pub mod domain;
pub mod presets;

/// Locks `m`, recovering the inner value if a thread panicked while holding it.
pub fn lock_unpoisoned<T>(m: &std::sync::Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    m.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}
