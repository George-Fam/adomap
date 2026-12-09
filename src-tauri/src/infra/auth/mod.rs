//! Authenticators (security-sensitive): `pat`, and `negotiate` (experimental until checked
//! against a real server): SSPI on Windows (`sspi`), GSSAPI with the `kinit` cache on Linux
//! (`gssapi`), not supported elsewhere.
pub mod channel_binding;
#[cfg(target_os = "linux")]
mod gssapi;
pub mod negotiate;
pub mod pat;
#[cfg(windows)]
mod sspi;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::{AuthKind, Connection};
use crate::services::ports::{AuthFactory, Authenticator};

use self::negotiate::NegotiateAuthenticator;
use self::pat::PatAuthenticator;

#[derive(Clone, Default)]
pub struct DefaultAuthFactory;

impl AuthFactory for DefaultAuthFactory {
    fn authenticator(
        &self,
        connection: &Connection,
        token: Option<Secret>,
    ) -> Result<Box<dyn Authenticator>, AppError> {
        match connection.auth {
            AuthKind::Pat => {
                let Some(token) = token else {
                    return Err(AppError::new(
                        ErrorCode::NoToken,
                        "No personal access token is saved for this server.",
                    ));
                };
                Ok(Box::new(PatAuthenticator::new(&token)?))
            }
            AuthKind::Windows => Ok(Box::new(NegotiateAuthenticator::new()?)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pat_needs_a_token_and_windows_depends_on_the_platform() {
        let factory = DefaultAuthFactory;
        let pat = Connection::default();
        assert!(factory
            .authenticator(&pat, Some(Secret::new("abc")))
            .is_ok());
        assert_eq!(
            factory.authenticator(&pat, None).err().unwrap().code,
            ErrorCode::NoToken
        );
        let windows = Connection {
            auth: AuthKind::Windows,
            ..Connection::default()
        };
        let result = factory.authenticator(&windows, None);
        if cfg!(any(target_os = "linux", windows)) {
            assert!(result.is_ok());
        } else {
            assert_eq!(result.err().unwrap().code, ErrorCode::NotImplemented);
        }
    }
}
