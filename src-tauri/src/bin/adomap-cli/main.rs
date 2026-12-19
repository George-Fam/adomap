//! `adomap-cli`: the desktop app's data on the command line, for scripts and the MCP package.
//!
//! A console executable (no `windows_subsystem` attribute, unlike the app's), so a parent
//! process reads its stdout on Windows too. It composes the app's own adapters and use cases
//! (`adomap_lib`): the same data directory, settings, profiles, cache, keyring entry, TLS and
//! CA settings, Windows sign-in and read-only allowlist. It never shows a window, and never
//! writes a local file or the keyring: the app may be running (`store.rs`).
//!
//! Output: JSON on stdout (`output.rs`). Errors: one line on stderr, exit code 1 (2 for a usage
//! error). No token, `Authorization` header or URL with credentials is ever printed.
mod args;
mod output;
mod store;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use adomap_lib::domain::error::{AppError, ErrorCode};
use adomap_lib::domain::settings::{resolve_profile, ProjectEntry, Settings};
use adomap_lib::infra::auth::DefaultAuthFactory;
use adomap_lib::infra::azure_devops::request::redact;
use adomap_lib::infra::azure_devops::AzureDevOpsSource;
use adomap_lib::infra::file_store::FileStore;
use adomap_lib::infra::presets::BuiltinPresets;
use adomap_lib::infra::secret_store::KeyringSecretStore;
use adomap_lib::services::app_service::AppService;
use adomap_lib::services::ports::{CacheStore, ProfileStore, SettingsStore};

use args::{Command, SnapshotArgs, USAGE};
use output::{ProjectRef, SnapshotOutput, FORMAT};
use store::{ReadOnlySecrets, SelectedProject};

/// The app's use cases over its own adapters, the keyring read only (`ReadOnlySecrets`) and the
/// files read only, with the selected project active (`SelectedProject`).
type Cli = AppService<
    AzureDevOpsSource,
    DefaultAuthFactory,
    ReadOnlySecrets<KeyringSecretStore>,
    SelectedProject,
    BuiltinPresets,
>;

/// The app's configuration, for its identifier (which names its data directory).
const TAURI_CONF: &str = include_str!("../../../tauri.conf.json");

fn main() -> ExitCode {
    match args::parse(std::env::args_os().skip(1)) {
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

/// The app's data directory, as Tauri resolves `app_data_dir()`: `dirs::data_dir()` joined
/// with the identifier of the base `tauri.conf.json`. It ignores `appDirectoriesOverride` and
/// the platform configs (`tauri.<platform>.conf.json`), none of which is set today: setting one
/// needs a change here.
fn data_dir() -> Result<PathBuf, AppError> {
    let conf: serde_json::Value = serde_json::from_str(TAURI_CONF)
        .map_err(|_| storage("The app configuration is unreadable."))?;
    let identifier = conf
        .get("identifier")
        .and_then(|v| v.as_str())
        .ok_or_else(|| storage("The app configuration has no identifier."))?;
    let base = dirs::data_dir()
        .ok_or_else(|| storage("Cannot find the user's application data directory."))?;
    Ok(base.join(identifier))
}

/// The tracked project `wanted` names: by id (any case), else by name (any case, surrounding
/// blanks aside, as the app compares names). A name more than one entry has (e.g. a project
/// known by its GUID and again by name only) is an error that lists their ids.
fn find_project<'a>(settings: &'a Settings, wanted: &str) -> Result<&'a ProjectEntry, AppError> {
    let wanted = wanted.trim();
    if let Some(p) = settings
        .projects
        .iter()
        .find(|p| p.id.eq_ignore_ascii_case(wanted))
    {
        return Ok(p);
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&ProjectEntry> = settings
        .projects
        .iter()
        .filter(|p| p.name.trim().to_lowercase() == lower)
        .collect();
    match named.as_slice() {
        [one] => Ok(one),
        [] => {
            let names: Vec<&str> = settings.projects.iter().map(|p| p.name.as_str()).collect();
            Err(AppError::new(
                ErrorCode::NotFound,
                format!(
                    "No tracked project named or with id '{wanted}'. Tracked projects: {}.",
                    if names.is_empty() {
                        "none".to_string()
                    } else {
                        names.join(", ")
                    }
                ),
            ))
        }
        many => {
            let ids: Vec<&str> = many.iter().map(|p| p.id.as_str()).collect();
            Err(AppError::new(
                ErrorCode::InvalidInput,
                format!(
                    "More than one tracked project is named '{wanted}': give one of their ids: {}.",
                    ids.join(", ")
                ),
            ))
        }
    }
}

/// Why there are no settings to read. The file (`SETTINGS` in `infra/file_store.rs`) exists but
/// did not load: unreadable, not valid JSON, or still in the 0.3 format, which only the app
/// migrates. Its content is never shown.
fn no_settings(dir: &Path) -> AppError {
    let file = dir.join("settings.json");
    if file.exists() {
        let message = format!(
            "The adomap settings in {} could not be read (unreadable, damaged, or from an older version). Open the adomap app once: it migrates settings from an older version; damaged ones must be entered again there.",
            file.display()
        );
        return AppError::new(ErrorCode::Storage, message);
    }
    AppError::new(
        ErrorCode::InvalidInput,
        format!(
            "No adomap settings in {}. Open the adomap app once and choose a project.",
            dir.display()
        ),
    )
}

/// `snapshot`: the selected project's cached data, or with `--refresh` fresh data, with its
/// profile and overlay, as JSON. Never writes a local file (`SelectedProject`) or the keyring
/// (`ReadOnlySecrets`); without `--refresh` nothing but the app's files is read (no keyring,
/// no request).
fn snapshot(a: &SnapshotArgs) -> Result<String, AppError> {
    let dir = data_dir()?;
    let files = FileStore::new(dir.clone());
    let settings = SettingsStore::load(&files).ok_or_else(|| no_settings(&dir))?;
    let selected = match &a.project {
        None => None,
        Some(wanted) => Some(find_project(&settings, wanted)?.id.clone()),
    };
    let store = SelectedProject::new(files.clone(), selected);
    if a.refresh {
        let legacy = files.migrated_from_v1();
        let service: Cli = AppService::new(
            AzureDevOpsSource,
            DefaultAuthFactory,
            ReadOnlySecrets::new(KeyringSecretStore),
            store.clone(),
            BuiltinPresets,
        )
        .with_migrated_projects(&legacy);
        // What the refresh learns and fetches stays in `store`, in memory.
        tauri::async_runtime::block_on(service.refresh())?;
    }
    render(&store, a.refresh)
}

/// The JSON for the active project of `store`, from its settings, profiles and cache, as the
/// app's `load_state` resolves them (without its keyring check).
fn render(store: &SelectedProject, refreshed: bool) -> Result<String, AppError> {
    let settings = SettingsStore::load(store).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidInput, "Settings are not configured yet.")
    })?;
    let project = settings
        .active()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "No project is selected yet."))?;
    let profiles = ProfileStore::list(store);
    let resolved = resolve_profile(&settings, project, |id| profiles.iter().any(|p| p.id == id));
    let (profile, profile_source) = resolved
        .and_then(|r| {
            let profile = profiles.iter().find(|p| p.id == r.profile_id)?;
            Some((profile, r.source))
        })
        .ok_or_else(|| {
            AppError::new(
                ErrorCode::NoProfile,
                format!(
                    "Project '{}' has no process profile yet: detect it or load a preset in the app.",
                    project.name
                ),
            )
        })?;
    // Only a cache of this server, collection and project name, as `load_state` checks.
    let cache = CacheStore::load(store, &project.id)
        .filter(|c| {
            c.server_url == settings.connection.server_url
                && c.collection == settings.connection.collection
                && c.project == project.name
        })
        .ok_or_else(|| {
            AppError::new(
                ErrorCode::NotFound,
                format!(
                    "No cached data for project '{}' yet: run with --refresh, or refresh it in the app.",
                    project.name
                ),
            )
        })?;
    let out = SnapshotOutput {
        format: FORMAT,
        app_version: env!("CARGO_PKG_VERSION"),
        project: ProjectRef {
            id: &project.id,
            name: &project.name,
            team: &project.team,
        },
        profile,
        profile_source,
        overlay: &project.overlay,
        fetched_at: cache.fetched_at,
        refreshed,
        snapshot: &cache.data,
    };
    serde_json::to_string(&out)
        .map_err(|e| AppError::new(ErrorCode::Unexpected, format!("Cannot write the JSON: {e}")))
}
