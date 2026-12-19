//! The team's shared profile from the web extension, for a project no local profile resolves:
//! the extension keeps its profiles in Azure DevOps extension data (`extension_data`). Read
//! with `GET`s only, through the app's transport and so its allowlist, TLS and CA settings.
use adomap_core::azure_devops::extension_data::{self, ExtensionId, SharedProfiles};
use adomap_lib::domain::dto::ProjectInfo;
use adomap_lib::domain::error::{AppError, ErrorCode};
use adomap_lib::domain::secret::Secret;
use adomap_lib::domain::settings::{
    validate_segment, AuthKind, Connection, ProjectEntry, Settings, Target,
};
use adomap_lib::infra::auth::DefaultAuthFactory;
use adomap_lib::infra::azure_devops::discovery;
use adomap_lib::infra::azure_devops::http::HttpTransport;
use adomap_lib::infra::azure_devops::request::SendAuthenticated;
use adomap_lib::services::ports::AuthFactory;

/// What the project lookup learnt: the project, and the `api-version` the server accepted,
/// which the extension data reads take with `-preview.1`.
pub struct Lookup {
    pub info: ProjectInfo,
    version: String,
}

/// Looks the project `query` (name or GUID) up. `token`: the PAT, `None` for Windows sign-in.
pub async fn lookup(
    connection: &Connection,
    token: Option<Secret>,
    query: &str,
) -> Result<Lookup, AppError> {
    let auth = DefaultAuthFactory.authenticator(connection, token)?;
    let transport = HttpTransport::new(&Target::collection(connection), auth.as_ref())?;
    let info = discovery::project_info(&transport, query).await?;
    let version = transport
        .api_version()
        .decided()
        .unwrap_or_else(|| connection.api_version_or_default());
    Ok(Lookup { info, version })
}

/// Reads what the web extension `extension` shares for the project `lookup` found.
pub async fn read(
    connection: &Connection,
    token: Option<Secret>,
    lookup: &Lookup,
    extension: &ExtensionId,
) -> Result<SharedProfiles, AppError> {
    let auth = DefaultAuthFactory.authenticator(connection, token)?;
    let data = Connection {
        api_version: extension_data::data_api_version(&lookup.version),
        ..connection.clone()
    };
    let reader = HttpTransport::new(&Target::collection(&data), auth.as_ref())?;
    extension_data::read_shared(&reader, extension, &lookup.info.id)
        .await
        .map_err(|e| {
            // Azure DevOps Server 25H2 answers the data of an extension not installed under
            // that id with 500 (the message is `map_status`'s, so stable).
            if e.code == ErrorCode::Server && e.message.contains("(HTTP 500)") {
                return AppError::new(
                    ErrorCode::Server,
                    format!(
                        "The server could not read the data of the web extension {extension} (HTTP 500): it is likely not installed under that id in this collection. If it is installed under another id (a test build), give it with --extension <publisher>.<id>."
                    ),
                );
            }
            let hint = match e.code {
                ErrorCode::Auth | ErrorCode::Forbidden if connection.auth == AuthKind::Pat => {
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
        })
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
