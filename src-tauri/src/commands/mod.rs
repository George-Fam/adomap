use std::time::Duration;

use tauri::ipc::{Channel, Request};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;
use tauri_plugin_opener::OpenerExt;

use crate::domain::dto::{AppSnapshot, ProjectInfo, Refreshed, SettingsForm, TeamInfo};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::history::{HistoryRequest, HistoryResult};
use crate::domain::mark::ReadMark;
use crate::domain::profile::{Detection, Profile};
use crate::domain::profile_rules::SaveScope;
use crate::domain::settings::ProjectOverlay;
use crate::services::app_service::SaveFor;
use crate::{pdf_file, text_file, App, Keyring, TraceFile};

const SLOW_KEYRING: Duration = Duration::from_secs(1);

// Commands that can touch the keyring are async, so they run off the main thread.
// A command that is not async runs on the main thread, which also draws the window:
// a keyring dialog there leaves the window blank. The bool in the answer says the
// keyring could not be read.
#[tauri::command]
pub async fn get_state(
    ask: bool,
    peek: bool,
    waiting: Channel<()>,
    handle: AppHandle,
) -> Result<(AppSnapshot, bool), AppError> {
    tauri::async_runtime::spawn_blocking(move || {
        let keyring = handle.state::<Keyring>();
        if peek {
            return (handle.state::<App>().peek_state(), false);
        }
        if ask {
            keyring.ask_again();
            handle.state::<App>().ask_again();
        }
        let notify = move || {
            let _ = waiting.send(());
        };
        let snapshot = keyring.watch(SLOW_KEYRING, notify, || handle.state::<App>().load_state());
        (snapshot, keyring.refused())
    })
    .await
    .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not load the saved state."))
}

#[tauri::command]
pub async fn refresh(
    code_sign_in: Option<bool>,
    asked: Option<bool>,
    app: State<'_, App>,
) -> Result<Refreshed, AppError> {
    if asked.unwrap_or(false) {
        app.ask_again();
    }
    app.refresh_with(code_sign_in.unwrap_or(false)).await
}

#[tauri::command]
pub async fn history(
    request: HistoryRequest,
    app: State<'_, App>,
) -> Result<HistoryResult, AppError> {
    app.history(request).await
}

#[tauri::command(async)]
pub fn save_settings(
    form: SettingsForm,
    check_only: Option<bool>,
    app: State<'_, App>,
) -> Result<Option<AppSnapshot>, AppError> {
    if check_only.unwrap_or(false) {
        return app.check_settings(form).map(|()| None);
    }
    app.save_settings(form).map(Some)
}

#[tauri::command]
pub async fn learn_project(app: State<'_, App>) -> Result<AppSnapshot, AppError> {
    app.learn_project().await
}

#[tauri::command]
pub async fn detect_profile(
    check: Option<bool>,
    app: State<'_, App>,
) -> Result<Detection, AppError> {
    if check.unwrap_or(false) {
        return app.check_process().await;
    }
    app.detect_profile().await
}

#[tauri::command(async)]
pub fn save_profile(
    profile: Profile,
    scope: SaveScope,
    overlay: Option<ProjectOverlay>,
    project_id: Option<String>,
    process_id: Option<String>,
    app: State<'_, App>,
) -> Result<AppSnapshot, AppError> {
    let target = SaveFor {
        id: project_id,
        process: process_id,
    };
    app.save_profile(profile, scope, overlay, Some(target))
}

#[tauri::command(async)]
pub fn delete_profile(id: String, app: State<'_, App>) -> Result<AppSnapshot, AppError> {
    app.delete_profile(&id)
}

#[tauri::command]
pub fn list_presets(app: State<'_, App>) -> Vec<Profile> {
    app.list_presets()
}

#[tauri::command]
pub async fn list_projects(app: State<'_, App>) -> Result<Vec<ProjectInfo>, AppError> {
    app.list_projects().await
}

#[tauri::command]
pub async fn list_teams(
    project_id: String,
    app: State<'_, App>,
) -> Result<Vec<TeamInfo>, AppError> {
    app.list_teams(&project_id).await
}

// The browser is opened from Rust with a backend-checked URL; the page has no opener access.
#[tauri::command]
pub async fn entra_sign_in(
    handle: AppHandle,
    app: State<'_, App>,
) -> Result<AppSnapshot, AppError> {
    app.entra_browser_sign_in(move |url| {
        handle
            .opener()
            .open_url(url, None::<&str>)
            .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not open the browser."))
    })
    .await
}

#[tauri::command(async)]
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

// Async, so reading and writing the files stays off the main thread.
#[tauri::command]
pub async fn read_mark(
    project_id: String,
    team: String,
    app: State<'_, App>,
) -> Result<Option<ReadMark>, AppError> {
    Ok(app.read_mark(&project_id, &team))
}

#[tauri::command]
pub async fn save_mark(
    project_id: String,
    team: String,
    fetched_at: u64,
    mark: ReadMark,
    app: State<'_, App>,
) -> Result<(), AppError> {
    app.save_mark(&project_id, &team, fetched_at, mark)
}

// The page never supplies a path; the user picks the destination in the native dialog.
#[tauri::command]
pub async fn save_text_file(
    name: String,
    mime: String,
    text: String,
    handle: AppHandle,
) -> Result<Option<String>, AppError> {
    let request = text_file::check(&name, &mime, &text)?;
    save_where_chosen(&handle, &request.name, request.filter, text.as_bytes()).await
}

// The bytes are the raw request body: as JSON, every byte would be a number.
#[tauri::command]
pub async fn save_pdf_file(
    request: Request<'_>,
    handle: AppHandle,
) -> Result<Option<String>, AppError> {
    let pdf = pdf_file::check(request.headers(), request.body())?;
    save_where_chosen(&handle, pdf.name, pdf_file::FILTER, pdf.bytes).await
}

// Writes only to the file the user picked, and gives back only its name.
async fn save_where_chosen(
    handle: &AppHandle,
    name: &str,
    (label, extension): (&str, &str),
    bytes: &[u8],
) -> Result<Option<String>, AppError> {
    let mut dialog = handle
        .dialog()
        .file()
        .set_file_name(name)
        .add_filter(label, &[extension]);
    if let Some(window) = handle.get_webview_window("main") {
        dialog = dialog.set_parent(&window);
    }
    let unexpected = || AppError::new(ErrorCode::Unexpected, "Could not open the save dialog.");
    // Off the main thread: the blocking dialog waits for the event loop.
    let chosen = tauri::async_runtime::spawn_blocking(move || dialog.blocking_save_file())
        .await
        .map_err(|_| unexpected())?;
    let Some(chosen) = chosen else {
        return Ok(None);
    };
    let path = chosen.into_path().map_err(|_| unexpected())?;
    std::fs::write(&path, bytes)
        .map_err(|_| AppError::new(ErrorCode::Storage, "Could not write the file."))?;
    Ok(Some(text_file::shown_name(&path)))
}
