//! The session's diagnose trace file, as the page may show it.
use std::path::{Path, PathBuf};

use crate::domain::error::{AppError, ErrorCode};

/// The diagnose trace file of this session (managed state, set up in `lib.rs`).
pub struct TraceFile(PathBuf);

impl TraceFile {
    pub fn new(path: PathBuf) -> Self {
        TraceFile(path)
    }

    /// The file, once a request was traced. Fails with `not_found` before.
    pub fn existing(&self) -> Result<&Path, AppError> {
        if self.0.is_file() {
            Ok(&self.0)
        } else {
            Err(AppError::new(
                ErrorCode::NotFound,
                "No trace in this session yet. Turn on diagnose mode, save, then refresh or detect the process.",
            ))
        }
    }
}
