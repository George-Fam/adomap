//! Authenticators (security-sensitive): `pat`, `negotiate` (experimental until checked
//! against a real server): SSPI on Windows (`sspi`), GSSAPI with the `kinit` cache on Linux
//! (`gssapi`), not supported elsewhere; and `entra` (Entra ID, Azure DevOps Services).
pub mod channel_binding;
pub mod entra;
#[cfg(target_os = "linux")]
mod gssapi;
pub mod negotiate;
pub mod pat;
#[cfg(windows)]
mod sspi;

use crate::domain::error::AppError;
use crate::domain::secret::Secret;
use crate::domain::settings::{AuthKind, Connection};
use crate::services::ports::{AuthFactory, Authenticator};

use self::entra::EntraAuthenticator;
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
            AuthKind::Pat => Ok(Box::new(PatAuthenticator::new(token.as_ref())?)),
            AuthKind::Windows => Ok(Box::new(NegotiateAuthenticator::new()?)),
            AuthKind::Entra => {
                // Fails closed for a settings file edited to another host or to plain HTTP.
                entra::check_services(&connection.server_url)?;
                Ok(Box::new(EntraAuthenticator::new(
                    connection.entra_token_key(),
                    token.as_ref(),
                    entra::identity::shared_http()?,
                )?))
            }
        }
    }

    /// Drops the connection's Entra ID access token and sign-in in progress from memory.
    fn sign_out(&self, connection: &Connection) {
        entra::forget(&connection.entra_token_key());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::error::ErrorCode;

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
