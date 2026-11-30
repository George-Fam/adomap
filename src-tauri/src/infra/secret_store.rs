//! The token lives in the system keyring, one entry per server. It never goes through a file or a log.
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

fn entry(server: &str) -> Result<Entry, AppError> {
    Entry::new(SERVICE, server).map_err(|_| keyring_error("The system keyring is unavailable."))
}

impl SecretStore for KeyringSecretStore {
    fn get(&self, server: &str) -> Result<Option<Secret>, AppError> {
        match entry(server)?.get_password() {
            Ok(t) => Ok(Some(Secret::new(t))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(keyring_error(
                "The system keyring is not reachable (is it running and unlocked?).",
            )),
        }
    }

    fn set(&self, server: &str, token: &str) -> Result<(), AppError> {
        entry(server)?
            .set_password(token)
            .map_err(|_| keyring_error("Could not save the token in the system keyring."))
    }

    fn delete(&self, server: &str) -> Result<(), AppError> {
        match entry(server)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(keyring_error(
                "Could not delete the token from the system keyring.",
            )),
        }
    }
}
