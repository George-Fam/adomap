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
use crate::domain::settings::{checked_kerberos_spn, AuthKind, Connection};
use crate::services::ports::{AuthExchange, AuthFactory, Authenticator};

use self::entra::EntraAuthenticator;
use self::negotiate::NegotiateAuthenticator;
use self::pat::PatAuthenticator;

struct SingleHeaderExchange(Option<Secret>);

impl SingleHeaderExchange {
    fn new(header: Secret) -> Self {
        SingleHeaderExchange(Some(header))
    }
}

impl AuthExchange for SingleHeaderExchange {
    fn next(&mut self, _challenge: Option<&str>) -> Result<Option<Secret>, AppError> {
        Ok(self.0.take())
    }
}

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
            AuthKind::Windows => {
                // Re-validate here because adomap-cli constructs connections without `Settings::normalized`.
                let spn = checked_kerberos_spn(
                    connection.kerberos_spn.as_deref(),
                    &connection.server_url,
                    connection.allow_http,
                )?;
                Ok(Box::new(NegotiateAuthenticator::new(spn)?))
            }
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

    fn sign_in(
        &self,
        connection: &Connection,
        start: bool,
    ) -> impl std::future::Future<Output = Result<Secret, AppError>> + Send {
        let key = connection.entra_token_key();
        let services = entra::check_services(&connection.server_url);
        async move {
            services?;
            let http = entra::identity::shared_http()?;
            entra::sign_in_step(http, &key, start).await
        }
    }

    fn browser_sign_in<O>(
        &self,
        connection: &Connection,
        open: O,
    ) -> impl std::future::Future<Output = Result<Secret, AppError>> + Send
    where
        O: FnOnce(&str) -> Result<(), AppError> + Send,
    {
        let key = connection.entra_token_key();
        let services = entra::check_services(&connection.server_url);
        async move {
            services?;
            let http = entra::identity::shared_http()?;
            entra::browser_sign_in(http, &key, open).await
        }
    }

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
