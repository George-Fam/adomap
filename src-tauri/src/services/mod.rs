pub mod app_service;
pub mod ports;
pub mod trace_file;

use std::time::{SystemTime, UNIX_EPOCH};

/// The current time in Unix seconds; 0 if the clock is before 1970.
pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}
