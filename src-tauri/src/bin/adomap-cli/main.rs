//! `adomap-cli`: the desktop app's data on the command line, for scripts and the MCP package.
//!
//! A console executable (no `windows_subsystem` attribute, unlike the app's), so a parent
//! process reads its stdout on Windows too. It composes the app's own adapters and use cases
//! (`adomap_lib`): the same data directory, settings, profiles, cache, keyring entry, TLS and
//! CA settings, Windows sign-in and read-only allowlist. It never shows a window.
//!
//! Output: JSON on stdout (`output.rs`). Errors: one line on stderr, exit code 1 (2 for a usage
//! error). No token, `Authorization` header or URL with credentials is ever printed.
mod args;
mod output;
mod store;

use std::io::Write;
use std::path::PathBuf;
use std::process::ExitCode;

use adomap_lib::domain::error::{AppError, ErrorCode};
use adomap_lib::domain::settings::{ProjectEntry, Settings};
use adomap_lib::infra::auth::DefaultAuthFactory;
use adomap_lib::infra::azure_devops::request::redact;
use adomap_lib::infra::azure_devops::AzureDevOpsSource;
use adomap_lib::infra::file_store::FileStore;
use adomap_lib::infra::presets::BuiltinPresets;
use adomap_lib::infra::secret_store::KeyringSecretStore;
use adomap_lib::infra::trace::{self, Tracer};
use adomap_lib::services::app_service::AppService;
use adomap_lib::services::ports::SettingsStore;

use args::{Command, SnapshotArgs, USAGE};
use output::{ProjectRef, SnapshotOutput, FORMAT};
use store::SelectedProject;

/// The app's use cases over its own adapters, the file store seen with the selected project
/// active.
type Cli = AppService<
    AzureDevOpsSource,
    DefaultAuthFactory,
    KeyringSecretStore,
    SelectedProject,
    BuiltinPresets,
>;

/// The app's configuration, for its identifier (which names its data directory).
const TAURI_CONF: &str = include_str!("../../../tauri.conf.json");

fn main() -> ExitCode {
    match args::parse(std::env::args().skip(1)) {
        Err(message) => {
            eprintln!("adomap-cli: {message}\n\n{USAGE}");
            ExitCode::from(2)
        }
        Ok(Command::Help) => {
            println!("{USAGE}");
            ExitCode::SUCCESS
        }
        Ok(Command::Version) => {
            println!("adomap-cli {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Ok(Command::Snapshot(a)) => match snapshot(&a).and_then(|json| print_out(&json)) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                print_error(&e);
                ExitCode::FAILURE
            }
        },
    }
}

/// One line on stderr: the error code (`ErrorCode`, snake case) and the message, redacted once
/// more although every message from a request already is.
fn print_error(e: &AppError) {
    let code = serde_json::to_value(e.code)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "unexpected".into());
    let hint = match e.code {
        ErrorCode::NoToken => " Save one in the adomap app (Settings).",
        _ => "",
    };
    eprintln!("adomap-cli: error [{code}]: {}{hint}", redact(&e.message));
}

fn print_out(json: &str) -> Result<(), AppError> {
    let mut out = std::io::stdout().lock();
    out.write_all(json.as_bytes())
        .and_then(|_| out.write_all(b"\n"))
        .and_then(|_| out.flush())
        .map_err(|e| {
            AppError::new(
                ErrorCode::Unexpected,
                format!("Cannot write the output: {e}"),
            )
        })
}

fn storage(message: impl Into<String>) -> AppError {
    AppError::new(ErrorCode::Storage, message)
}

/// The app's data directory, as Tauri resolves `app_data_dir()` (`dirs::data_dir()` joined
/// with the identifier; this app sets no directory override): `$XDG_DATA_HOME` or
/// `~/.local/share` on Linux, `~/Library/Application Support` on macOS, `%APPDATA%` (the
/// roaming application data folder) on Windows.
fn data_dir() -> Result<PathBuf, AppError> {
    let conf: serde_json::Value = serde_json::from_str(TAURI_CONF)
        .map_err(|_| storage("The app configuration is unreadable."))?;
    let identifier = conf
        .get("identifier")
        .and_then(|v| v.as_str())
        .ok_or_else(|| storage("The app configuration has no identifier."))?;
    let base = base_data_dir()
        .ok_or_else(|| storage("Cannot find the user's application data directory."))?;
    Ok(base.join(identifier))
}

fn env_dir(name: &str) -> Option<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
}

#[cfg(windows)]
fn base_data_dir() -> Option<PathBuf> {
    env_dir("APPDATA")
}

#[cfg(target_os = "macos")]
fn base_data_dir() -> Option<PathBuf> {
    env_dir("HOME").map(|h| h.join("Library/Application Support"))
}

#[cfg(all(unix, not(target_os = "macos")))]
fn base_data_dir() -> Option<PathBuf> {
    env_dir("XDG_DATA_HOME").or_else(|| env_dir("HOME").map(|h| h.join(".local/share")))
}

/// The tracked project `wanted` names: by id (any case), else by name (any case, surrounding
/// blanks aside, as the app compares names).
fn find_project<'a>(settings: &'a Settings, wanted: &str) -> Option<&'a ProjectEntry> {
    let wanted = wanted.trim();
    settings
        .projects
        .iter()
        .find(|p| p.id.eq_ignore_ascii_case(wanted))
        .or_else(|| {
            let lower = wanted.to_lowercase();
            settings
                .projects
                .iter()
                .find(|p| p.name.trim().to_lowercase() == lower)
        })
}

/// `snapshot`: the selected project's cached data (refreshed first with `--refresh`) with its
/// profile and overlay, as JSON.
fn snapshot(a: &SnapshotArgs) -> Result<String, AppError> {
    let dir = data_dir()?;
    let files = FileStore::new(dir.clone());
    let settings = SettingsStore::load(&files).ok_or_else(|| {
        AppError::new(
            ErrorCode::InvalidInput,
            format!(
                "No adomap settings in {}. Open the adomap app once and choose a project.",
                dir.display()
            ),
        )
    })?;
    let selected =
        match &a.project {
            None => None,
            Some(wanted) => {
                let found =
                    find_project(&settings, wanted).ok_or_else(|| {
                        let names: Vec<&str> =
                            settings.projects.iter().map(|p| p.name.as_str()).collect();
                        AppError::new(
                            ErrorCode::NotFound,
                            format!(
                        "No tracked project named or with id '{wanted}'. Tracked projects: {}.",
                        if names.is_empty() { "none".to_string() } else { names.join(", ") }
                    ),
                        )
                    })?;
                Some(found.id.clone())
            }
        };

    // Diagnose mode, as in the app: the saved setting, read each time a transport is built.
    let saved = files.clone();
    trace::install(Tracer::new(&dir, move || {
        SettingsStore::load(&saved).is_some_and(|s| s.diagnose)
    }));
    let legacy = files.migrated_from_v1();
    let service: Cli = AppService::new(
        AzureDevOpsSource,
        DefaultAuthFactory,
        KeyringSecretStore,
        SelectedProject::new(files, selected),
        BuiltinPresets,
    )
    .with_migrated_projects(&legacy);

    if a.refresh {
        tauri::async_runtime::block_on(service.refresh())?;
    }
    let state = service.load_state();
    let project = state
        .settings
        .as_ref()
        .and_then(|s| s.active())
        .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "No project is selected yet."))?;
    let profile = state.profile.as_ref().ok_or_else(|| {
        AppError::new(
            ErrorCode::NoProfile,
            format!(
                "Project '{}' has no process profile yet: detect it or load a preset in the app.",
                project.name
            ),
        )
    })?;
    let (Some(data), Some(fetched_at)) = (&state.data, state.fetched_at) else {
        return Err(AppError::new(
            ErrorCode::NotFound,
            format!(
                "No cached data for project '{}' yet: run with --refresh, or refresh it in the app.",
                project.name
            ),
        ));
    };
    let out = SnapshotOutput {
        format: FORMAT,
        app_version: env!("CARGO_PKG_VERSION"),
        project: ProjectRef {
            id: &project.id,
            name: &project.name,
            team: &project.team,
        },
        profile,
        // Set whenever `profile` is.
        profile_source: state.profile_source.ok_or_else(|| {
            AppError::new(ErrorCode::Unexpected, "The profile source is unknown.")
        })?,
        overlay: &project.overlay,
        fetched_at,
        refreshed: a.refresh,
        snapshot: data,
    };
    serde_json::to_string(&out)
        .map_err(|e| AppError::new(ErrorCode::Unexpected, format!("Cannot write the JSON: {e}")))
}
