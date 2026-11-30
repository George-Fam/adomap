//! Authenticators (security-sensitive). Wave 1 `http` worker: `pat`. Wave 2: Negotiate
//! (SSPI on Windows, GSSAPI with the `kinit` cache on Linux), experimental until verified.
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::Settings;
use crate::services::ports::{AuthFactory, Authenticator};

#[derive(Clone, Default)]
pub struct DefaultAuthFactory;

impl AuthFactory for DefaultAuthFactory {
    fn authenticator(
        &self,
        _settings: &Settings,
        _token: Option<Secret>,
    ) -> Result<Box<dyn Authenticator>, AppError> {
        Err(AppError::new(
            ErrorCode::NotImplemented,
            "Authentication is not implemented yet.",
        ))
    }
}
