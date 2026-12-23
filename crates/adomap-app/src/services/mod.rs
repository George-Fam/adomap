pub mod app_service;
mod held_sign_in;
pub mod ports;

use std::time::{SystemTime, UNIX_EPOCH};

use crate::domain::error::AppError;
use crate::domain::secret::Secret;
use crate::domain::settings::Settings;
use crate::services::ports::SecretStore;

pub fn unix_now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

pub fn read_pat_token<K: SecretStore>(
    secrets: &K,
    settings: &Settings,
) -> Result<Option<(Secret, bool)>, AppError> {
    if let Some(token) = secrets.get(&settings.connection.token_key())? {
        return Ok(Some((token, false)));
    }
    match settings.legacy_keyring_account.as_deref() {
        Some(legacy) => Ok(secrets.get(legacy)?.map(|t| (t, true))),
        None => Ok(None),
    }
}
