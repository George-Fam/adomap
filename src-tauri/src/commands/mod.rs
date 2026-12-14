//! Tauri commands: read arguments, call a use case, return its result. No logic.
use std::path::PathBuf;

use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::domain::dto::{AppSnapshot, ProjectInfo, Refreshed, SettingsForm, TeamInfo};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::{Detection, Profile};
use crate::domain::settings::ProjectOverlay;
use crate::App;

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

/// Saves a process profile and, if given, the overlay of `project_id` (default: the active
/// project).
#[tauri::command]
pub fn save_profile(
    profile: Profile,
    overlay: Option<ProjectOverlay>,
    project_id: Option<String>,
    app: State<'_, App>,
) -> Result<AppSnapshot, AppError> {
    app.save_profile(profile, overlay, project_id)
}

#[tauri::command]
pub fn list_presets(app: State<'_, App>) -> Vec<Profile> {
    app.list_presets()
}

/// The projects of the collection. Not implemented yet (#9): fails with `not_implemented`.
#[tauri::command]
pub async fn list_projects(app: State<'_, App>) -> Result<Vec<ProjectInfo>, AppError> {
    app.list_projects().await
}

/// The teams of a project. Not implemented yet (#9): fails with `not_implemented`.
#[tauri::command]
pub async fn list_teams(
    project_id: String,
    app: State<'_, App>,
) -> Result<Vec<TeamInfo>, AppError> {
    app.list_teams(&project_id).await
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

/// The diagnose trace file of this session (managed state, set up in `lib.rs`).
pub struct TraceFile(pub PathBuf);

/// Shows this session's diagnose trace in the file manager. Fails with `not_found` until a
/// request was traced.
#[tauri::command]
pub fn reveal_trace(handle: AppHandle, file: State<'_, TraceFile>) -> Result<(), AppError> {
    if !file.0.is_file() {
        return Err(AppError::new(
            ErrorCode::NotFound,
            "No trace in this session yet. Turn on diagnose mode, save, then refresh or detect the process.",
        ));
    }
    handle
        .opener()
        .reveal_item_in_dir(&file.0)
        .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not show the trace file."))
}
