//! Process discovery (wave 1, `discovery` worker). Fallback chain: backlog configuration,
//! type categories, levels inferred from parent links (`domain::infer`), then the closest
//! preset. Each fallback and each mismatch becomes a `DetectionNote`; nothing is hard-coded.
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::{Detection, Profile};
use crate::domain::settings::Settings;

use super::transport::Transport;

pub async fn detect<T: Transport>(
    _transport: &T,
    _settings: &Settings,
    _presets: &[Profile],
) -> Result<Detection, AppError> {
    Err(AppError::new(
        ErrorCode::NotImplemented,
        "Process detection is not implemented yet.",
    ))
}
