//! No `windows_subsystem` attribute (unlike the desktop app), so parent processes can read
//! stdout on Windows. Read commands never write local files because the desktop app may be
//! running (a refresh token rotated during one is kept for that run only); `login` and `logout`
//! update the keyring, clear saved work item data, and write `cache/sign-in.json`.
mod args;
mod output;
mod shared;
mod store;
mod token_input;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use adomap_app::domain::error::{AppError, ErrorCode};
use adomap_app::domain::history::HistoryRequest;
use adomap_app::domain::profile::Profile;
use adomap_app::domain::secret::Secret;
use adomap_app::domain::settings::{
    is_provisional_id, lane_teams as lane_teams_of, resolve_profile, validate_segment,
    validate_server_url, AuthKind, Connection, ProjectEntry, ProjectOverlay, Settings, Target,
    MAX_LANE_TEAMS,
};
use adomap_app::infra::auth::entra;
use adomap_app::infra::auth::DefaultAuthFactory;
use adomap_app::infra::azure_devops::discovery;
use adomap_app::infra::azure_devops::http::HttpTransport;
use adomap_app::infra::azure_devops::request::redact;
use adomap_app::infra::azure_devops::transport::{Scope, Transport};
use adomap_app::infra::azure_devops::AzureDevOpsSource;
use adomap_app::infra::file_store::FileStore;
use adomap_app::infra::secret_store::KeyringSecretStore;
use adomap_app::services::app_service::{sign_in_marker, AppService};
use adomap_app::services::ports::{
    AuthFactory, CacheStore, ProfileStore, SecretStore, SettingsStore,
};

use adomap_core::azure_devops::extension_data::{ExtensionId, SharedProfiles};
use args::{CliConnection, Command, ConnectionArgs, HistoryArgs, LoginArgs, SnapshotArgs};
use output::{HistoryOutput, ProjectRef, SnapshotOutput, FORMAT};
use store::{CliAuth, ReadOnlySecrets, SelectedProject};

type Cli =
    AppService<AzureDevOpsSource, CliAuth, ReadOnlySecrets<KeyringSecretStore>, SelectedProject>;

const TAURI_CONF: &str = include_str!("../../../src-tauri/tauri.conf.json");

fn main() -> ExitCode {
    match args::parse(std::env::args_os().skip(1)) {
        Err(message) => {
            eprintln!("adomap-cli: {message}");
            ExitCode::from(2)
        }
        Ok(Command::Help(text) | Command::Version(text)) => {
            print!("{text}");
            ExitCode::SUCCESS
        }
        Ok(Command::Snapshot(a)) => done(snapshot(&a).and_then(|json| print_out(&json))),
        Ok(Command::History(a)) => done(history(&a).and_then(|json| print_out(&json))),
        Ok(Command::Login(a)) => done(login(&a)),
        Ok(Command::Logout(a)) => done(logout(&a)),
    }
}

fn done(result: Result<(), AppError>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            print_error(&e);
            ExitCode::FAILURE
        }
    }
}

fn warn(message: &str) {
    eprintln!("adomap-cli: warning: {}", redact(message));
}

/// Redacts the message again as defense in depth, even though request errors are already
/// redacted.
fn print_error(e: &AppError) {
    let code = serde_json::to_value(e.code)
        .ok()
        .and_then(|v| v.as_str().map(str::to_string))
        .unwrap_or_else(|| "unexpected".into());
    let hint = match e.code {
        ErrorCode::NoToken => {
            " Save one in the adomap app (Settings), or run adomap-cli login (login --entra for an Entra ID sign-in)."
        }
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

fn block_on<F: std::future::Future>(task: F) -> F::Output {
    static RUNTIME: std::sync::OnceLock<tokio::runtime::Runtime> = std::sync::OnceLock::new();
    RUNTIME
        .get_or_init(|| tokio::runtime::Runtime::new().expect("cannot start the async runtime"))
        .block_on(task)
}

// Must match Tauri's app_data_dir(): ignores appDirectoriesOverride and platform configs
// (tauri.<platform>.conf.json), so adding one there requires updating this.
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

// Must match SETTINGS in infra/file_store.rs.
/// Never include the settings file's contents in the error; only the desktop app migrates 0.3
/// settings.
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
            "No adomap settings in {}. Open the adomap app once and choose a project, or give --server and --collection.",
            dir.display()
        ),
    )
}

/// Without --refresh, reads only the app's local files (no keyring access and no network
/// requests).
fn snapshot(a: &SnapshotArgs) -> Result<String, AppError> {
    let extension = match &a.extension {
        Some(text) => ExtensionId::parse(text)?,
        None => ExtensionId::default(),
    };
    if let (Some(c), Some(project)) = (&a.connection.server, &a.project) {
        return detached_snapshot(
            c,
            a.entra,
            project,
            a.team.as_deref(),
            &a.lane_teams,
            &extension,
        );
    }
    let (files, settings) = desktop_settings()?;
    let selected = match &a.project {
        None => None,
        Some(wanted) => Some(find_project(&settings, wanted)?.id.clone()),
    };
    let store = SelectedProject::new(files.clone(), selected).with_team(a.team.clone());
    // Read before the data so data from an earlier sign-in never carries a later marker.
    let sign_in = Some(sign_in_marker(&files));
    if a.refresh {
        let legacy = files.migrated_from_v1();
        let service: Cli = AppService::new(
            AzureDevOpsSource,
            CliAuth,
            ReadOnlySecrets::new(KeyringSecretStore),
            store.clone(),
        )
        .with_migrated_projects(&legacy);
        block_on(async {
            shared_fallback(&store, &extension).await?;
            refresh(&service, &store).await
        })?;
    }
    render(&store, a.refresh, sign_in)
}

/// The output names the fields that this refresh used. The store keeps the profile in memory only.
async fn refresh(service: &Cli, store: &SelectedProject) -> Result<(), AppError> {
    match service.refresh().await?.profile {
        Some(used) => ProfileStore::save(store, &used),
        None => Ok(()),
    }
}

fn history(a: &HistoryArgs) -> Result<String, AppError> {
    let extension = match &a.extension {
        Some(text) => ExtensionId::parse(text)?,
        None => ExtensionId::default(),
    };
    let (files, settings) = desktop_settings()?;
    let selected = match &a.project {
        None => None,
        Some(wanted) => Some(find_project(&settings, wanted)?.id.clone()),
    };
    let store = SelectedProject::new(files.clone(), selected);
    let legacy = files.migrated_from_v1();
    let service: Cli = AppService::new(
        AzureDevOpsSource,
        CliAuth,
        ReadOnlySecrets::new(KeyringSecretStore),
        store.clone(),
    )
    .with_migrated_projects(&legacy);
    let request = HistoryRequest {
        instants: a.instants.clone(),
        iteration: a.iteration.clone(),
    };
    let result = block_on(async {
        shared_fallback(&store, &extension).await?;
        service.history(request).await
    })?;
    let settings = SettingsStore::load(&store).ok_or_else(|| {
        AppError::new(ErrorCode::InvalidInput, "Settings are not configured yet.")
    })?;
    let project = settings
        .active()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "No project is selected yet."))?;
    let out = HistoryOutput {
        format: FORMAT,
        app_version: env!("CARGO_PKG_VERSION"),
        project: ProjectRef {
            id: &project.id,
            name: &project.name,
            team: &project.team,
            // History ignores lane teams: it is the primary team's.
            lane_teams: &[],
            team_units: &project.team_units,
        },
        result: &result,
    };
    serde_json::to_string(&out)
        .map_err(|e| AppError::new(ErrorCode::Unexpected, format!("Cannot write the JSON: {e}")))
}

fn desktop_settings() -> Result<(FileStore, Settings), AppError> {
    let dir = data_dir()?;
    let files = FileStore::new(dir.clone());
    let settings = SettingsStore::load(&files).ok_or_else(|| no_settings(&dir))?;
    Ok((files, settings))
}

// Validated the same way as the app's settings so the keyring key matches.
fn cli_connection(c: &CliConnection, entra: bool) -> Result<Connection, AppError> {
    // The app's message would point to its "Allow plain HTTP" setting, which the command line
    // does not have.
    if c.server_url
        .trim()
        .to_ascii_lowercase()
        .starts_with("http://")
    {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            "adomap-cli needs an https:// server address.",
        ));
    }
    let connection = Connection {
        server_url: validate_server_url(&c.server_url, false)?,
        collection: validate_segment(&c.collection, "collection")?,
        auth: if entra {
            AuthKind::Entra
        } else {
            AuthKind::Pat
        },
        ca_cert_path: c.ca_file.trim().to_string(),
        ..Connection::default()
    };
    if entra {
        services_only(&connection)?;
    }
    Ok(connection)
}

fn services_only(connection: &Connection) -> Result<(), AppError> {
    entra::check_services(&connection.server_url)
}

fn no_token() -> AppError {
    AppError::new(ErrorCode::NoToken, "No access token saved for this server.")
}

fn no_entra_sign_in() -> AppError {
    AppError::new(
        ErrorCode::NoToken,
        "No Entra ID sign-in is saved for this connection.",
    )
}

fn entra_token(connection: &Connection) -> Result<Secret, AppError> {
    KeyringSecretStore
        .get(&connection.entra_token_key())?
        .ok_or_else(no_entra_sign_in)
}

/// For PAT auth, falls back to the legacy adomap 0.3 keyring key if the token has not been
/// migrated.
fn desktop_token(settings: &Settings) -> Result<Option<Secret>, AppError> {
    match settings.connection.auth {
        AuthKind::Windows => Ok(None),
        AuthKind::Entra => {
            // A settings file edited to another host or to plain HTTP: refused before the
            // keyring is read.
            services_only(&settings.connection)?;
            entra_token(&settings.connection).map(Some)
        }
        AuthKind::Pat => adomap_app::services::read_pat_token(&KeyringSecretStore, settings)?
            .map(|(t, _)| Some(t))
            .ok_or_else(no_token),
    }
}

fn no_shared_profile(project: &str, extension: &ExtensionId) -> AppError {
    AppError::new(
        ErrorCode::NoProfile,
        format!(
            "Project '{project}' has no process profile: none here, and none shared for it by the web extension {extension}. Open the adomap hub in that project and save a profile, or detect one in the app. If the extension is installed under another id (a test build), give it with --extension <publisher>.<id>."
        ),
    )
}

fn resolves(settings: &Settings, project: &ProjectEntry, profiles: &[Profile]) -> bool {
    resolve_profile(settings, project, |id| profiles.iter().any(|p| p.id == id)).is_some()
}

// Look up the project before reading extension data: if the learnt process resolves a local
// profile, we avoid needing the Extension data (read) token scope.
async fn shared_fallback(store: &SelectedProject, extension: &ExtensionId) -> Result<(), AppError> {
    let Some(mut settings) = SettingsStore::load(store) else {
        return Ok(());
    };
    let Some(project) = settings.active().cloned() else {
        return Ok(());
    };
    let local = ProfileStore::list(store);
    if resolves(&settings, &project, &local) {
        return Ok(());
    }
    let token = desktop_token(&settings)?;
    let query = if is_provisional_id(&project.id) {
        &project.name
    } else {
        &project.id
    };
    let lookup = shared::lookup(&settings.connection, token.clone(), query).await?;
    if let Some(p) = settings.projects.iter_mut().find(|p| p.id == project.id) {
        shared::learn_process(p, &lookup.info, &SharedProfiles::default());
        let learnt = p.clone();
        if resolves(&settings, &learnt, &local) {
            return SettingsStore::save(store, &settings);
        }
    }
    let shared = shared::read(&settings.connection, token, &lookup, extension).await?;
    // Keeps the project's local overlay when falling back to a shared profile.
    shared::apply(&mut settings, &project.id, &lookup.info, &shared, false);
    let resolved = settings
        .active()
        .is_some_and(|p| resolves(&settings, p, &shared.profiles));
    if !resolved {
        return Err(no_shared_profile(&project.name, extension));
    }
    shared.warnings.iter().for_each(|w| warn(w));
    store.use_shared(settings, shared.profiles);
    Ok(())
}

fn detached_snapshot(
    c: &CliConnection,
    entra: bool,
    query: &str,
    team: Option<&str>,
    lanes: &[String],
    extension: &ExtensionId,
) -> Result<String, AppError> {
    let connection = cli_connection(c, entra)?;
    let token = if entra {
        entra_token(&connection)?
    } else {
        KeyringSecretStore
            .get(&connection.token_key())?
            .ok_or_else(no_token)?
    };
    block_on(async {
        let lookup = shared::lookup(&connection, Some(token.clone()), query).await?;
        let shared = shared::read(&connection, Some(token.clone()), &lookup, extension).await?;
        let info = lookup.info;
        let team = match team.map(str::trim).filter(|t| !t.is_empty()) {
            Some(t) => shared::find_team(&connection, Some(token.clone()), &info.id, t).await?,
            None => String::new(),
        };
        let mut lane_teams = Vec::new();
        for lane in lanes {
            lane_teams
                .push(shared::find_team(&connection, Some(token.clone()), &info.id, lane).await?);
        }
        if lanes.len() > MAX_LANE_TEAMS {
            warn(&format!(
                "only the first {MAX_LANE_TEAMS} lane teams are fetched."
            ));
        }
        let entry = ProjectEntry {
            id: info.id.clone(),
            name: info.name.clone(),
            lane_teams: lane_teams_of(&team, &lane_teams),
            team,
            profile_id: None,
            process_template_id: String::new(),
            overlay: ProjectOverlay::default(),
            team_units: Default::default(),
            previous_profile_id: None,
            ask_profile: false,
            shown_types: vec![],
        };
        let mut settings = Settings {
            connection,
            projects: vec![entry],
            active_project: Some(info.id.clone()),
            ..Settings::default()
        };
        shared::apply(&mut settings, &info.id, &info, &shared, true);
        let resolved = settings
            .active()
            .is_some_and(|p| resolves(&settings, p, &shared.profiles));
        if !resolved {
            return Err(no_shared_profile(&info.name, extension));
        }
        shared.warnings.iter().for_each(|w| warn(w));
        let store = SelectedProject::detached(settings.clone());
        store.use_shared(settings, shared.profiles);
        let service: Cli = AppService::new(
            AzureDevOpsSource,
            CliAuth,
            ReadOnlySecrets::new(KeyringSecretStore),
            store.clone(),
        );
        refresh(&service, &store).await?;
        render(&store, true, None)
    })
}

fn sign_ins(
) -> Result<AppService<AzureDevOpsSource, CliAuth, KeyringSecretStore, SelectedProject>, AppError> {
    let store = SelectedProject::new(FileStore::new(data_dir()?), None).writing_caches();
    Ok(AppService::new(
        AzureDevOpsSource,
        CliAuth,
        KeyringSecretStore,
        store,
    ))
}

/// Verifies the token with one read-only request before saving it to the keyring, clearing
/// saved work item data, and updating `cache/sign-in.json`.
fn login(a: &LoginArgs) -> Result<(), AppError> {
    let (connection, project) = match &a.connection.server {
        Some(c) => {
            let app = desktop_settings().ok().map(|(_, s)| s);
            (
                app_spelling(cli_connection(c, a.entra)?, app.as_ref()),
                a.project.clone(),
            )
        }
        None => {
            let (_, settings) = desktop_settings()?;
            if settings.connection.auth == AuthKind::Windows && !a.entra {
                return Err(AppError::new(
                    ErrorCode::InvalidInput,
                    "The app signs in to this server without a token.",
                ));
            }
            let project = match &a.project {
                Some(wanted) => Some(match find_project(&settings, wanted) {
                    Ok(p) if is_provisional_id(&p.id) => p.name.clone(),
                    Ok(p) => p.id.clone(),
                    Err(_) => wanted.clone(),
                }),
                None => settings.active().map(|p| p.name.clone()),
            };
            (settings.connection, project)
        }
    };
    if a.entra || connection.auth == AuthKind::Entra {
        let connection = Connection {
            auth: AuthKind::Entra,
            ..connection
        };
        return entra_login(&connection, project.as_deref());
    }
    let place = redact(&connection.token_key());
    let token = token_input::read_token(&format!("Personal access token for {place}: "))?;
    let scrub = |mut e: AppError| {
        e.message = e.message.replace(token.expose(), "<redacted>");
        e
    };
    block_on(check_token(&connection, &token, project.as_deref())).map_err(scrub)?;
    sign_ins()?
        .store_token(&connection, &token)
        .map_err(scrub)?;
    eprintln!("adomap-cli: token checked and saved in the system keyring for {place}.");
    Ok(())
}

/// Verifies the sign-in with one read-only request before saving the refresh token to the
/// keyring; never prints a token.
fn entra_login(connection: &Connection, project: Option<&str>) -> Result<(), AppError> {
    services_only(connection)?;
    let place = redact(&connection.token_key());
    let key = connection.entra_token_key();
    let http = entra::identity::shared_http()?;
    let refresh_token = block_on(entra::device_code_sign_in(
        http,
        &key,
        |device| {
            eprintln!(
                "adomap-cli: {} Waiting for the sign-in (the code expires in {} minutes)...",
                device.instruction(),
                device.lifetime.as_secs().div_ceil(60)
            );
        },
        // Blocks this runtime thread between polls: nothing else runs during login.
        |interval| async move { std::thread::sleep(interval) },
    ))?;
    block_on(check_token(connection, &refresh_token, project))?;
    sign_ins()?.store_token(connection, &refresh_token)?;
    eprintln!(
        "adomap-cli: signed in with Entra ID; the sign-in is saved in the system keyring for {place}."
    );
    Ok(())
}

// Match the app's collection casing so the keyring key matches the app's.
fn app_spelling(mut connection: Connection, app: Option<&Settings>) -> Connection {
    if let Some(s) = app {
        if s.connection.server_url == connection.server_url
            && s.connection.collection.to_lowercase() == connection.collection.to_lowercase()
        {
            connection.collection = s.connection.collection.clone();
        }
    }
    connection
}

async fn check_token(
    connection: &Connection,
    token: &Secret,
    project: Option<&str>,
) -> Result<(), AppError> {
    let auth = DefaultAuthFactory.authenticator(connection, Some(token.clone()))?;
    let transport = HttpTransport::new(&Target::collection(connection), auth.as_ref())?;
    match project {
        Some(p) => discovery::project_info(&transport, p).await.map(|_| ()),
        None => {
            let body = transport
                .get(&Scope::Collection, "projects", &[("$top", "1")])
                .await?;
            if is_project_list(&body) {
                Ok(())
            } else {
                Err(AppError::new(
                    ErrorCode::Server,
                    "The server's answer is not a list of projects: check the server address and collection.",
                ))
            }
        }
    }
}

fn is_project_list(body: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(body).is_ok_and(|v| {
        v.get("count").is_some_and(serde_json::Value::is_u64)
            && v.get("value").is_some_and(serde_json::Value::is_array)
    })
}

// With --server, desktop settings are still read to find any legacy adomap 0.3 keyring entry.
/// Also removes any legacy adomap 0.3 keyring entry for this connection, or the desktop app
/// would still use it.
fn logout(a: &ConnectionArgs) -> Result<(), AppError> {
    let connection = match &a.server {
        Some(c) => {
            let app = match desktop_settings() {
                Ok((_, s)) => Some(s),
                Err(e) => {
                    if e.code == ErrorCode::Storage {
                        warn("The adomap settings could not be read: a token adomap 0.3 saved for this connection may remain in the keyring. Open the app once, then run logout again.");
                    }
                    None
                }
            };
            app_spelling(cli_connection(c, false)?, app.as_ref())
        }
        None => desktop_settings()?.1.connection,
    };
    let place = redact(&connection.token_key());
    if sign_ins()?.forget_token(&connection)? {
        eprintln!("adomap-cli: token or sign-in deleted from the system keyring for {place}.");
    } else {
        eprintln!("adomap-cli: no token or sign-in was saved for {place}.");
    }
    Ok(())
}

fn render(
    store: &SelectedProject,
    refreshed: bool,
    sign_in: Option<u64>,
) -> Result<String, AppError> {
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
                    "Project '{}' has no process profile yet: detect it or load a preset in the app, or run with --refresh to use the profile the team shares in the adomap web extension.",
                    project.name
                ),
            )
        })?;
    // Must match the cache identity check in the app's `load_state`.
    let cache = CacheStore::load(store, &project.id)
        .filter(|c| c.is_for(&settings.target(project)))
        .ok_or_else(|| {
            // Parsed by adomap-mcp to drop snapshots held from an earlier sign-in.
            if let Some(n) = sign_in {
                eprintln!("adomap-cli: sign_in {n}");
            }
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
            lane_teams: &project.lane_teams,
            team_units: &project.team_units,
        },
        profile,
        profile_source,
        overlay: &project.overlay,
        fetched_at: cache.fetched_at,
        refreshed,
        sign_in,
        snapshot: &cache.data,
    };
    serde_json::to_string(&out)
        .map_err(|e| AppError::new(ErrorCode::Unexpected, format!("Cannot write the JSON: {e}")))
}
