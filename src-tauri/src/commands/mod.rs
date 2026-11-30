//! Tauri commands: read arguments, call a use case, return its result. No logic.
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::domain::dto::{AppSnapshot, Refreshed, SettingsForm};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::{Detection, Profile};
use crate::infra::auth::DefaultAuthFactory;
use crate::infra::azure_devops::AzureDevOpsSource;
use crate::infra::file_store::FileStore;
use crate::infra::presets::BuiltinPresets;
use crate::infra::secret_store::KeyringSecretStore;
use crate::services::app_service::AppService;

/// The use cases wired to the real adapters.
pub type App = AppService<
    AzureDevOpsSource,
    DefaultAuthFactory,
    KeyringSecretStore,
    FileStore,
    BuiltinPresets,
>;

#[tauri::command]
pub fn get_state(app: State<'_, App>) -> AppSnapshot {
    app.load_state()
}

#[tauri::command]
pub async fn refresh(app: State<'_, App>) -> Result<Refreshed, AppError> {
    app.refresh().await
}

#[tauri::command]
pub fn save_settings(form: SettingsForm, app: State<'_, App>) -> Result<AppSnapshot, AppError> {
    app.save_settings(form)
}

/// Detects the process; the page reviews the result and saves it with `save_profile`.
#[tauri::command]
pub async fn detect_profile(app: State<'_, App>) -> Result<Detection, AppError> {
    app.detect_profile().await
}

#[tauri::command]
pub fn save_profile(profile: Profile, app: State<'_, App>) -> Result<AppSnapshot, AppError> {
    app.save_profile(profile)
}

#[tauri::command]
pub fn list_presets(app: State<'_, App>) -> Vec<Profile> {
    app.list_presets()
}

#[tauri::command]
pub fn clear_token(app: State<'_, App>) -> Result<AppSnapshot, AppError> {
    app.clear_token()
}

#[tauri::command]
pub fn open_item(id: u32, handle: AppHandle, app: State<'_, App>) -> Result<(), AppError> {
    let url = app.item_url(id)?;
    handle
        .opener()
        .open_url(url, None::<&str>)
        .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not open the browser."))
}
