//! Tauri commands: read arguments, call a use case, return its result. No logic.
use tauri::{AppHandle, State};
use tauri_plugin_opener::OpenerExt;

use crate::domain::dto::{AppSnapshot, ProjectInfo, Refreshed, SettingsForm, TeamInfo};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::history::{HistoryRequest, HistoryResult};
use crate::domain::profile::{Detection, Profile};
use crate::domain::settings::ProjectOverlay;
use crate::services::trace_file::TraceFile;
use crate::App;

#[tauri::command]
pub fn get_state(app: State<'_, App>) -> AppSnapshot {
    app.load_state()
}

#[tauri::command]
pub async fn refresh(app: State<'_, App>) -> Result<Refreshed, AppError> {
    app.refresh().await
}

/// History snapshots of the active project, for the pace charts. Read-only: WIQL `ASOF` and
/// `workitemsbatch` `asOf`; past instants come from the cache.
#[tauri::command]
pub async fn history(
    request: HistoryRequest,
    app: State<'_, App>,
) -> Result<HistoryResult, AppError> {
    app.history(request).await
}

#[tauri::command]
pub fn save_settings(form: SettingsForm, app: State<'_, App>) -> Result<AppSnapshot, AppError> {
    app.save_settings(form)
}

/// Learns the active project's GUID and process with one lookup, while either is unknown.
#[tauri::command]
pub async fn learn_project(app: State<'_, App>) -> Result<AppSnapshot, AppError> {
    app.learn_project().await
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

/// Deletes a saved profile that no project uses and that is no default (a local file only).
#[tauri::command]
pub fn delete_profile(id: String, app: State<'_, App>) -> Result<AppSnapshot, AppError> {
    app.delete_profile(&id)
}

#[tauri::command]
pub fn list_presets(app: State<'_, App>) -> Vec<Profile> {
    app.list_presets()
}

/// The projects of the collection, with the process of each.
#[tauri::command]
pub async fn list_projects(app: State<'_, App>) -> Result<Vec<ProjectInfo>, AppError> {
    app.list_projects().await
}

/// The teams of a project, with its default team.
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

/// Shows this session's diagnose trace in the file manager. Fails with `not_found` until a
/// request was traced.
#[tauri::command]
pub fn reveal_trace(handle: AppHandle, file: State<'_, TraceFile>) -> Result<(), AppError> {
    handle
        .opener()
        .reveal_item_in_dir(file.existing()?)
        .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not show the trace file."))
}
