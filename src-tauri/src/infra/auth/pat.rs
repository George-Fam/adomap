//! Personal access token: one step, `Basic base64(":" + token)`, sent pre-emptively.
use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::services::ports::{AuthExchange, Authenticator};

pub struct PatAuthenticator {
    header: Secret,
}

impl PatAuthenticator {
    /// Fails with `NoToken` when there is no token, or an empty one. The service checks for a
    /// missing token first; this check also refuses an empty one.
    pub fn new(token: Option<&Secret>) -> Result<Self, AppError> {
        let Some(token) = token.filter(|t| !t.expose().trim().is_empty()) else {
            return Err(AppError::new(
                ErrorCode::NoToken,
                "No personal access token is saved for this server.",
            ));
        };
        let encoded = STANDARD.encode(format!(":{}", token.expose()));
        Ok(PatAuthenticator {
            header: Secret::new(format!("Basic {encoded}")),
        })
    }
}

impl Authenticator for PatAuthenticator {
    fn begin(&self, _host: &str) -> Result<Box<dyn AuthExchange>, AppError> {
        Ok(Box::new(PatExchange {
            header: Some(self.header.clone()),
        }))
    }
}

/// Gives the header once. A challenge after it means the token was rejected: nothing more to send.
struct PatExchange {
    header: Option<Secret>,
}

impl AuthExchange for PatExchange {
    fn next(&mut self, _challenge: Option<&str>) -> Result<Option<Secret>, AppError> {
        Ok(self.header.take())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_is_basic_with_empty_user_and_sent_once() {
        let auth = PatAuthenticator::new(Some(&Secret::new("abc"))).unwrap();
        let mut exchange = auth.begin("tfs.example.com").unwrap();
        let first = exchange.next(None).unwrap().unwrap();
        // base64(":abc")
        assert_eq!(first.expose(), "Basic OmFiYw==");
        assert!(exchange
            .next(Some("Basic realm=\"tfs.example.com\""))
            .unwrap()
            .is_none());
        // A new handshake starts again with the header.
        assert!(auth
            .begin("tfs.example.com")
            .unwrap()
            .next(None)
            .unwrap()
            .is_some());
    }

    #[test]
    fn empty_token_is_no_token() {
        let err = PatAuthenticator::new(Some(&Secret::new("  ")))
            .err()
            .unwrap();
        assert_eq!(err.code, ErrorCode::NoToken);
    }
}
