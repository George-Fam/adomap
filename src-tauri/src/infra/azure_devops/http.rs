//! Real `Transport` (wave 1, `http` worker, security-sensitive).
//!
//! - reqwest with rustls and the OS trust store, plus `settings.ca_cert_path` (PEM) if set.
//!   No option to ignore certificate errors.
//! - Auth: `Authenticator::begin(host)`, pre-emptive header, then answer 401 challenges.
//! - `api-version`: `settings.api_version`, probing downward (7.1, 7.0, 6.0, 5.0) when the
//!   server rejects it.
//! - Read-only allowlist, kept here only and tested: `GET` anything under the configured
//!   collection, `POST` only `PostEndpoint` targets. No redirects to other hosts.
//! - Never log a token, an `Authorization` header or a URL with credentials.
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::settings::Settings;
use crate::services::ports::Authenticator;

use super::transport::{PostEndpoint, Scope, Transport};

pub struct HttpTransport<'a> {
    _settings: Settings,
    _auth: &'a dyn Authenticator,
}

impl<'a> HttpTransport<'a> {
    pub fn new(settings: &Settings, auth: &'a dyn Authenticator) -> Result<Self, AppError> {
        Ok(HttpTransport {
            _settings: settings.clone(),
            _auth: auth,
        })
    }
}

fn not_implemented() -> AppError {
    AppError::new(
        ErrorCode::NotImplemented,
        "The HTTP client is not implemented yet.",
    )
}

impl Transport for HttpTransport<'_> {
    async fn get(
        &self,
        _scope: &Scope,
        _resource: &str,
        _query: &[(&str, &str)],
    ) -> Result<Vec<u8>, AppError> {
        Err(not_implemented())
    }

    async fn post(
        &self,
        _endpoint: PostEndpoint,
        _body: &serde_json::Value,
    ) -> Result<Vec<u8>, AppError> {
        Err(not_implemented())
    }
}
