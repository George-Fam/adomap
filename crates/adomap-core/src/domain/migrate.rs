use serde::Deserialize;
use serde_json::Value;

use super::error::{AppError, ErrorCode};
use super::profile::{new_profile_id, Profile, PROFILE_FORMAT};
use super::settings::{
    default_api_version, default_collection, provisional_project_id, AuthKind, Connection,
    ProjectEntry, ProjectOverlay, Settings, Theme,
};

/// `settings.json` before 0.4. Defaults as that version read them.
#[derive(Deserialize)]
struct SettingsV1 {
    server_url: String,
    #[serde(default = "default_collection")]
    collection: String,
    #[serde(default)]
    project: String,
    #[serde(default)]
    auth: AuthKind,
    #[serde(default = "default_api_version")]
    api_version: String,
    #[serde(default)]
    allow_http: bool,
    #[serde(default)]
    ca_cert_path: String,
    #[serde(default)]
    theme: Theme,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Migrated {
    pub settings: Settings,
    pub profile: Option<Profile>,
    pub notes: Vec<String>,
}

fn unreadable(what: &str) -> AppError {
    AppError::new(
        ErrorCode::Storage,
        format!("The {what} of the previous version could not be read."),
    )
}

/// Whether `settings.json` content is format 1, the only one without a `format` key.
pub fn is_settings_v1(json: &[u8]) -> bool {
    serde_json::from_slice::<Value>(json).is_ok_and(|v| v.is_object() && v.get("format").is_none())
}

pub fn profile_from_v1(json: &Value) -> Result<(Profile, ProjectOverlay), AppError> {
    let mut v = json.clone();
    let obj = v
        .as_object_mut()
        .filter(|o| o.get("format").and_then(Value::as_u64) == Some(1))
        .ok_or_else(|| unreadable("profile"))?;
    let wiql_filter = match obj.remove("wiql_filter") {
        Some(Value::String(s)) => s,
        _ => String::new(),
    };
    obj.insert("format".into(), PROFILE_FORMAT.into());
    let profile: Profile = serde_json::from_value(v).map_err(|_| unreadable("profile"))?;
    let overlay = ProjectOverlay {
        wiql_filter,
        ..ProjectOverlay::default()
    };
    Ok((profile, overlay))
}

/// Ignores an unreadable profile, matching 0.3 (the caller backs up the old files).
pub fn from_v1(settings: &[u8], profile: Option<&[u8]>) -> Result<Migrated, AppError> {
    let old: SettingsV1 = serde_json::from_slice(settings).map_err(|_| unreadable("settings"))?;
    let upgraded = profile
        .and_then(|bytes| serde_json::from_slice::<Value>(bytes).ok())
        .and_then(|v| profile_from_v1(&v).ok());
    let (profile, overlay) = match upgraded {
        Some((mut p, overlay)) => {
            p.id = new_profile_id(&p.name, &[]);
            (Some(p), overlay)
        }
        None => (None, ProjectOverlay::default()),
    };
    let mut notes = Vec::new();
    let projects: Vec<ProjectEntry> = match old.project.trim() {
        "" => {
            if !overlay.wiql_filter.trim().is_empty() {
                notes.push(format!(
                    "The previous version had a WIQL filter but no project, so it is not used: {}",
                    overlay.wiql_filter.trim()
                ));
            }
            Vec::new()
        }
        name => vec![ProjectEntry {
            id: provisional_project_id(name),
            name: name.to_string(),
            team: String::new(),
            lane_teams: Vec::new(),
            profile_id: None,
            process_template_id: String::new(),
            overlay,
            team_units: Default::default(),
            previous_profile_id: None,
            ask_profile: false,
            shown_types: vec![],
        }],
    };
    Ok(Migrated {
        settings: Settings {
            active_project: projects.first().map(|p| p.id.clone()),
            projects,
            default_profile_id: profile.as_ref().map(|p| p.id.clone()),
            connection: Connection {
                server_url: old.server_url.clone(),
                collection: old.collection,
                auth: old.auth,
                api_version: old.api_version,
                allow_http: old.allow_http,
                ca_cert_path: old.ca_cert_path,
                kerberos_spn: None,
            },
            theme: old.theme,
            // 0.3 kept one token per server; with one connection, that entry is its token.
            legacy_keyring_account: Some(old.server_url.clone()).filter(|s| !s.is_empty()),
            ..Settings::default()
        },
        profile,
        notes,
    })
}
