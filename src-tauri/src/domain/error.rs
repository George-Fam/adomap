//! Error as the page sees it: a stable code and a displayable message.
use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Cause of a failure; the page uses it to decide what to do, the message is for display.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ErrorCode {
    NoToken,
    /// No saved process profile: detect one or load a preset.
    NoProfile,
    InvalidInput,
    Network,
    Tls,
    Auth,
    Forbidden,
    NotFound,
    Server,
    Unexpected,
    /// The WIQL query matched more work items than the server allows (20,000): narrow the scope.
    QueryTooLarge,
    /// A request the read-only allowlist refused to send.
    Blocked,
    Keyring,
    Storage,
    NotImplemented,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct AppError {
    pub code: ErrorCode,
    pub message: String,
}

impl AppError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        AppError {
            code,
            message: message.into(),
        }
    }
}

impl fmt::Display for AppError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for AppError {}
