//! The token lives in the system keyring, one entry per server and collection (account
//! `Connection::token_key`; before 0.4 it was the server URL). It never goes through a file or a log.
use keyring::Entry;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::services::ports::SecretStore;

const SERVICE: &str = "io.github.adomap";

fn keyring_error(message: &str) -> AppError {
    AppError::new(ErrorCode::Keyring, message)
}

/// Secret Service (Linux), Keychain (macOS) or Credential Manager (Windows).
#[derive(Clone, Default)]
pub struct KeyringSecretStore;

fn entry(key: &str) -> Result<Entry, AppError> {
    Entry::new(SERVICE, key).map_err(|_| keyring_error("The system keyring is unavailable."))
}

impl SecretStore for KeyringSecretStore {
    fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
        match entry(key)?.get_password() {
            Ok(t) => Ok(Some(Secret::new(t))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(keyring_error(
                "The system keyring is not reachable (is it running and unlocked?).",
            )),
        }
    }

    fn set(&self, key: &str, token: &str) -> Result<(), AppError> {
        entry(key)?
            .set_password(token)
            .map_err(|_| keyring_error("Could not save the token in the system keyring."))
    }

    fn delete(&self, key: &str) -> Result<(), AppError> {
        match entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(keyring_error(
                "Could not delete the token from the system keyring.",
            )),
        }
    }
}
