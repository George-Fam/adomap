//! Authenticators (security-sensitive). Wave 1 `http` worker: `pat`. Wave 2: Negotiate
//! (SSPI on Windows, GSSAPI with the `kinit` cache on Linux), experimental until verified.
pub mod pat;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::{AuthKind, Settings};
use crate::services::ports::{AuthFactory, Authenticator};

use self::pat::PatAuthenticator;

#[derive(Clone, Default)]
pub struct DefaultAuthFactory;

impl AuthFactory for DefaultAuthFactory {
    fn authenticator(
        &self,
        settings: &Settings,
        token: Option<Secret>,
    ) -> Result<Box<dyn Authenticator>, AppError> {
        match settings.auth {
            AuthKind::Pat => {
                let Some(token) = token else {
                    return Err(AppError::new(
                        ErrorCode::NoToken,
                        "No personal access token is saved for this server.",
                    ));
                };
                Ok(Box::new(PatAuthenticator::new(&token)?))
            }
            AuthKind::Windows => Err(AppError::new(
                ErrorCode::NotImplemented,
                "Windows authentication is experimental, not available yet.",
            )),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pat_needs_a_token_and_windows_is_not_available() {
        let factory = DefaultAuthFactory;
        let pat = Settings::default();
        assert!(factory
            .authenticator(&pat, Some(Secret::new("abc")))
            .is_ok());
        assert_eq!(
            factory.authenticator(&pat, None).err().unwrap().code,
            ErrorCode::NoToken
        );
        let windows = Settings {
            auth: AuthKind::Windows,
            ..Settings::default()
        };
        assert_eq!(
            factory.authenticator(&windows, None).err().unwrap().code,
            ErrorCode::NotImplemented
        );
    }
}
