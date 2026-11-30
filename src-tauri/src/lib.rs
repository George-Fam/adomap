//! adomap: composition of the application. Layers: `domain` (pure), `services` (use cases),
//! `infra` (Azure DevOps, keyring, files) and `commands` (thin Tauri handles).
pub mod commands;
pub mod domain;
pub mod infra;
pub mod services;

use tauri::{Manager, WebviewWindowBuilder};

use crate::commands::App;
use crate::infra::auth::DefaultAuthFactory;
use crate::infra::azure_devops::AzureDevOpsSource;
use crate::infra::file_store::FileStore;
use crate::infra::presets::BuiltinPresets;
use crate::infra::secret_store::KeyringSecretStore;
use crate::services::app_service::AppService;

/// Runs the application; returns when the window is closed.
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_opener::init())
        .setup(|app| {
            let files = FileStore::new(app.path().app_data_dir()?);
            let service: App = AppService::new(
                AzureDevOpsSource,
                DefaultAuthFactory,
                KeyringSecretStore,
                files,
                BuiltinPresets,
            );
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
            WebviewWindowBuilder::from_config(app.handle(), &config)?
                .on_navigation(move |url| {
                    matches!(url.scheme(), "tauri" | "about")
                        || url.host_str() == Some("tauri.localhost")
                        || dev_origin.as_ref() == Some(&url.origin())
                })
                .build()?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_state,
            commands::refresh,
            commands::save_settings,
            commands::detect_profile,
            commands::save_profile,
            commands::list_presets,
            commands::clear_token,
            commands::open_item
        ])
        .run(tauri::generate_context!())
        .expect("error while running the application");
}
