//! adomap: composition of the application. Layers: `domain` (pure), `services` (use cases),
//! `infra` (Azure DevOps, keyring, files) and `commands` (thin Tauri handles).
//!
//! `domain` lives in `adomap-core` (shared with the web extension), `services` and `infra` in
//! `adomap-app` (shared with `adomap-cli`). They are re-exported here, so `crate::domain`,
//! `crate::services` and `crate::infra` keep their places below `commands`.
pub mod commands;
pub mod text_file;

pub use adomap_app::{domain, infra, services};

use tauri::{AppHandle, Manager, Runtime, WebviewWindowBuilder};
use tauri_plugin_window_state::{StateFlags, WindowExt};

use crate::infra::auth::DefaultAuthFactory;
use crate::infra::azure_devops::AzureDevOpsSource;
use crate::infra::file_store::FileStore;
use crate::infra::presets::BuiltinPresets;
use crate::infra::secret_store::KeyringSecretStore;
use crate::infra::trace::{self, Tracer};
use crate::services::app_service::AppService;
use crate::services::ports::SettingsStore;
use crate::services::trace_file::TraceFile;

/// The use cases wired to the real adapters (composition root).
pub type App = AppService<
    AzureDevOpsSource,
    DefaultAuthFactory,
    KeyringSecretStore,
    FileStore,
    BuiltinPresets,
>;

/// Runs the application; returns when the window is closed.
pub fn run() {
    tauri::Builder::default()
        .plugin(
            // The main window restores its state in `setup`, before it is shown, without a size no screen holds.
            tauri_plugin_window_state::Builder::default()
                .skip_initial_state("main")
                .build(),
        )
        .plugin(tauri_plugin_opener::init())
        // Used from Rust only (`save_text_file`): the page has no dialog permission.
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            let files = FileStore::new(data_dir.clone());
            // The files of 0.3, once, after a backup. On failure they stay as they were, the app
            // starts as on a first launch, and the page shows why.
            let warnings = match files.migrate() {
                Ok(notes) => notes.unwrap_or_default(),
                Err(e) => vec![format!(
                    "The settings of the previous version could not be migrated ({}). They are kept in a backup-0.3 folder of the app data directory; enter the settings again.",
                    e.message
                )],
            };
            // At each launch, not only the one that migrated: the migrated project's process
            // may be learnt at a later one.
            let legacy = files.migrated_from_v1();
            // Diagnose mode: `--diagnose`, or the saved setting, read when each transport is built.
            let cli_diagnose = std::env::args_os().skip(1).any(|a| a == "--diagnose");
            let saved = files.clone();
            let tracer = Tracer::new(&data_dir, move || {
                cli_diagnose || SettingsStore::load(&saved).is_some_and(|s| s.diagnose)
            });
            app.manage(TraceFile::new(tracer.path()));
            trace::install(tracer);
            let service: App = AppService::new(
                AzureDevOpsSource,
                DefaultAuthFactory,
                KeyringSecretStore,
                files,
                BuiltinPresets,
            )
            .with_warnings(warnings)
            .with_migrated_projects(&legacy);
            app.manage(service);
            let config = app
                .config()
                .app
                .windows
                .first()
                .ok_or("main window missing from tauri.conf.json")?
                .clone();
            // `tauri dev` serves the page from `devUrl`; allow that origin in debug builds only.
            let dev_origin = cfg!(debug_assertions)
                .then(|| app.config().build.dev_url.as_ref().map(|u| u.origin()))
                .flatten();
            let window = WebviewWindowBuilder::from_config(app.handle(), &config)?
                .visible(false)
                .on_navigation(move |url| {
                    matches!(url.scheme(), "tauri" | "about")
                        || url.host_str() == Some("tauri.localhost")
                        || dev_origin.as_ref() == Some(&url.origin())
                })
                .build()?;
            let mut flags = StateFlags::all() - StateFlags::VISIBLE;
            if !saved_size_fits(app.handle()) {
                flags -= StateFlags::SIZE;
            }
            // A missing or unreadable saved state leaves the size from tauri.conf.json.
            let _ = window.restore_state(flags);
            window.show()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::refresh,
            commands::history,
            commands::save_settings,
            commands::learn_project,
            commands::detect_profile,
            commands::save_profile,
            commands::delete_profile,
            commands::list_presets,
            commands::list_projects,
            commands::list_teams,
            commands::clear_token,
            commands::entra_sign_in,
            commands::open_item,
            commands::reveal_trace,
            commands::save_text_file
        ])
        .run(tauri::generate_context!())
        .expect("error while running the application");
}

/// Whether the saved size of the main window fits on at least one screen. True when none is saved.
///
/// The saved state can hold a size larger than every screen (seen on Wayland with screens at
/// different scales: it grew on each launch). GTK then cannot allocate the window and the app
/// aborts, so such a size is not restored and the size from tauri.conf.json is used instead.
fn saved_size_fits<R: Runtime>(app: &AppHandle<R>) -> bool {
    // The plugin's file: `{ "<label>": { "width": .., "height": .., .. } }`, physical pixels.
    let saved = || -> Option<(u64, u64)> {
        let path = app
            .path()
            .app_config_dir()
            .ok()?
            .join(tauri_plugin_window_state::DEFAULT_FILENAME);
        let all: serde_json::Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
        let main = all.get("main")?;
        Some((main.get("width")?.as_u64()?, main.get("height")?.as_u64()?))
    };
    let Some((width, height)) = saved() else {
        return true;
    };
    app.available_monitors().is_ok_and(|ms| {
        ms.iter().any(|m| {
            let area = m.work_area().size;
            width <= u64::from(area.width) && height <= u64::from(area.height)
        })
    })
}
