//! The team's shared profile from the web extension, for a project no local profile resolves:
//! the extension keeps its profiles in Azure DevOps extension data (`extension_data`). Read
//! with `GET`s only, through the app's transport and so its allowlist, TLS and CA settings.
use adomap_core::azure_devops::extension_data::{self, SharedProfiles};
use adomap_lib::domain::dto::ProjectInfo;
use adomap_lib::domain::error::{AppError, ErrorCode};
use adomap_lib::domain::secret::Secret;
use adomap_lib::domain::settings::{validate_segment, Connection, ProjectEntry, Settings, Target};
use adomap_lib::infra::auth::DefaultAuthFactory;
use adomap_lib::infra::azure_devops::discovery;
use adomap_lib::infra::azure_devops::http::HttpTransport;
use adomap_lib::infra::azure_devops::request::SendAuthenticated;
use adomap_lib::services::ports::AuthFactory;

/// Looks the project `query` (name or GUID) up, then reads the extension's shared profiles
/// for it. The lookup settles the `api-version`, which the extension data reads take with
/// `-preview.1`. `token`: the PAT, `None` for Windows sign-in.
pub async fn lookup_and_read(
    connection: &Connection,
    token: Option<Secret>,
    query: &str,
) -> Result<(ProjectInfo, SharedProfiles), AppError> {
    let auth = DefaultAuthFactory.authenticator(connection, token)?;
    let lookup = HttpTransport::new(&Target::collection(connection), auth.as_ref())?;
    let info = discovery::project_info(&lookup, query).await?;
    let version = lookup
        .api_version()
        .decided()
        .unwrap_or_else(|| connection.api_version_or_default());
    let data = Connection {
        api_version: extension_data::data_api_version(&version),
        ..connection.clone()
    };
    let reader = HttpTransport::new(&Target::collection(&data), auth.as_ref())?;
    let shared = extension_data::read_shared(&reader, &info.id)
        .await
        .map_err(|e| {
            let hint = match e.code {
                ErrorCode::Auth | ErrorCode::Forbidden => {
                    " The token may lack the Extension data (read) scope."
                }
                _ => "",
            };
            AppError::new(
                e.code,
                format!(
                    "The web extension's shared profiles could not be read: {}{hint}",
                    e.message
                ),
            )
        })?;
    Ok((info, shared))
}

/// The team `wanted` of the project `project_id`, by name in any case (surrounding blanks
/// aside), as the server spells it: one read-only listing of the project's teams. An unknown
/// team is `NotFound`, with the project's teams.
pub async fn find_team(
    connection: &Connection,
    token: Option<Secret>,
    project_id: &str,
    wanted: &str,
) -> Result<String, AppError> {
    let wanted = validate_segment(wanted, "team")?;
    let auth = DefaultAuthFactory.authenticator(connection, token)?;
    let transport = HttpTransport::new(&Target::collection(connection), auth.as_ref())?;
    let teams = discovery::list_teams(&transport, project_id).await?;
    let lower = wanted.to_lowercase();
    if let Some(t) = teams.iter().find(|t| t.name.trim().to_lowercase() == lower) {
        return Ok(t.name.clone());
    }
    let names: Vec<&str> = teams.iter().map(|t| t.name.as_str()).collect();
    Err(AppError::new(
        ErrorCode::NotFound,
        format!(
            "No team named '{wanted}' in this project. Its teams: {}.",
            if names.is_empty() {
                "none".to_string()
            } else {
                names.join(", ")
            }
        ),
    ))
}

/// `settings` with the shared profile choice for the project `id`: its pin, the process
/// defaults and the collection default become the shared ones; its process, if unknown, the
/// one the server or the shared document gives. `overlay`: also take the shared overlay (a
/// project that exists only on the command line).
pub fn apply(
    settings: &mut Settings,
    id: &str,
    info: &ProjectInfo,
    shared: &SharedProfiles,
    overlay: bool,
) {
    settings.process_defaults = shared.process_defaults.clone();
    settings.default_profile_id = shared.default_profile_id.clone();
    if let Some(p) = settings.projects.iter_mut().find(|p| p.id == id) {
        learn_process(p, info, shared);
        p.profile_id = shared.project.profile_id.clone();
        if overlay {
            p.overlay = shared.project.overlay.clone();
        }
    }
}

/// Fills an unknown process template id from the server, else the shared document.
pub fn learn_process(project: &mut ProjectEntry, info: &ProjectInfo, shared: &SharedProfiles) {
    if project.process_template_id.is_empty() {
        project.process_template_id = if info.process_template_id.is_empty() {
            shared.project.process_template_id.clone()
        } else {
            info.process_template_id.to_ascii_lowercase()
        };
    }
}
