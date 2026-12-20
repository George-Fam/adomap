//! User settings and validation of what they type. The token is never part of these.
//!
//! One connection (server and collection), the tracked projects with their overlays, the
//! active project, and which process profile each project uses (`resolve_profile`).
use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::error::{AppError, ErrorCode};

#[derive(Debug, Clone, PartialEq)]
pub struct ValidationError(pub String);

impl fmt::Display for ValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for ValidationError {}

impl From<ValidationError> for AppError {
    fn from(e: ValidationError) -> Self {
        AppError::new(ErrorCode::InvalidInput, e.0)
    }
}

fn invalid<T>(message: &str) -> Result<T, ValidationError> {
    Err(ValidationError(message.to_string()))
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum Theme {
    #[default]
    System,
    Light,
    Dark,
}

/// How the app authenticates.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum AuthKind {
    /// Personal access token sent as HTTP Basic auth.
    #[default]
    Pat,
    /// Windows integrated authentication (Negotiate: Kerberos or NTLM). Azure DevOps Server
    /// only. Experimental.
    Windows,
    /// Microsoft Entra ID sign-in (OAuth 2.0 device code flow), sent as a Bearer access
    /// token. Azure DevOps Services only (`is_services_host`). Added in 0.7: an older build
    /// cannot read settings that use it.
    Entra,
}

/// Whether `server_url` is on Azure DevOps Services over HTTPS: `https://dev.azure.com`, or a
/// legacy `https://<org>.visualstudio.com`, on the default port, without user information.
/// Parsed as a URL (as the transport does), so the host checked is the one requests go to.
/// The one test for where an Entra ID access token may be sent (settings, authenticator,
/// transport).
pub fn is_services_host(server_url: &str) -> bool {
    let Ok(url) = url::Url::parse(server_url.trim()) else {
        return false;
    };
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return false;
    }
    let Some(url::Host::Domain(host)) = url.host() else {
        return false;
    };
    let host = host.trim_end_matches('.');
    host == "dev.azure.com"
        || host
            .strip_suffix(".visualstudio.com")
            .is_some_and(|org| !org.is_empty() && !org.contains('.'))
}

pub(crate) fn default_collection() -> String {
    "DefaultCollection".into()
}

/// Default REST `api-version`: 7.1 is the highest accepted by the primary target (Azure DevOps Server 25H2).
pub(crate) fn default_api_version() -> String {
    "7.1".into()
}

/// Current settings file format. Format 1 (before 0.4, no `format` key) held one project;
/// `super::migrate` turns it into this one.
pub const SETTINGS_FORMAT: u32 = 2;

/// Prefix of a provisional project id, used until the project's GUID is known.
const PROVISIONAL_PREFIX: &str = "local-";
/// Longest id of a project or a process profile. Ids name files, so they stay short.
const MAX_ID_LEN: usize = 64;

/// The server, the collection and how to sign in. One token per connection (`token_key`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Connection {
    /// Server root including any virtual directory, e.g. `https://tfs.example.com/tfs`.
    pub server_url: String,
    #[serde(default = "default_collection")]
    pub collection: String,
    #[serde(default)]
    pub auth: AuthKind,
    #[serde(default = "default_api_version")]
    pub api_version: String,
    /// On-prem servers are often plain HTTP on an intranet; this must be a conscious choice.
    #[serde(default)]
    pub allow_http: bool,
    /// Path to a PEM file with a private CA certificate, for servers behind an internal CA.
    #[serde(default)]
    pub ca_cert_path: String,
}

impl Default for Connection {
    fn default() -> Self {
        Connection {
            server_url: String::new(),
            collection: default_collection(),
            auth: AuthKind::default(),
            api_version: default_api_version(),
            allow_http: false,
            ca_cert_path: String::new(),
        }
    }
}

impl Connection {
    /// `api_version` trimmed, or the default when it is empty: an empty version would switch
    /// off the downward probe.
    pub fn api_version_or_default(&self) -> String {
        match self.api_version.trim() {
            "" => default_api_version(),
            v => v.to_string(),
        }
    }

    /// Keyring account of this connection's token: the collection URL,
    /// `{server_url}/{percent-encoded collection}`. One token per server and collection.
    pub fn token_key(&self) -> String {
        format!(
            "{}/{}",
            self.server_url.trim_end_matches('/'),
            encode_segment(&self.collection)
        )
    }

    /// Keyring account of this connection's Entra ID refresh token: `entra:` then `token_key`.
    /// An entry of its own, so a PAT and a sign-in of one connection never replace each other.
    pub fn entra_token_key(&self) -> String {
        format!("entra:{}", self.token_key())
    }
}

/// The project-specific part of a profile. Applies to one project, never shared.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct ProjectOverlay {
    /// Extra WIQL condition joined with `AND` to the generated `WHERE` clause. Empty for none.
    #[serde(default)]
    pub wiql_filter: String,
    /// Only items under this area path (field `fields.area_path` of the profile). Empty for all.
    #[serde(default)]
    pub area_path: String,
    /// Types hidden in this project, on top of the process profile's `hidden_types`.
    #[serde(default)]
    pub hidden_types: Vec<String>,
    /// States hidden in this project, on top of the process profile's `hidden_states`.
    #[serde(default)]
    pub hidden_states: Vec<String>,
}

/// A tracked project of the connection's collection.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectEntry {
    /// The key: the project's GUID (lowercase), so a rename breaks nothing. A project known by
    /// name only (typed in, or migrated from 0.3) has a provisional id (`local-…`) until its
    /// GUID is known. Names the project's cache file, so it passes `is_valid_id`. When the GUID
    /// is learnt (#9), the entry takes it, `active_project` is rewritten to match, and the
    /// provisional cache file is dropped (a cache is regenerated by the next refresh).
    pub id: String,
    /// Display name, also the project's URL segment.
    pub name: String,
    /// Team whose area paths and sprints a refresh fetches, and whose backlog configuration
    /// detection reads. Empty: a refresh fetches the whole project, and detection reads the
    /// project's default team.
    #[serde(default)]
    pub team: String,
    /// More teams fetched with `team`, one Roadmap lane each (`Snapshot::teams`), in the order
    /// picked. Never holds `team`; at most `MAX_LANE_TEAMS` (`Settings::normalized`). Empty: only
    /// `team`.
    #[serde(default)]
    pub lane_teams: Vec<String>,
    /// Process profile pinned on this project. `None`: see `resolve_profile`.
    #[serde(default)]
    pub profile_id: Option<String>,
    /// The project's process template id (`templateTypeId`, lowercase). Empty while unknown.
    #[serde(default)]
    pub process_template_id: String,
    #[serde(default)]
    pub overlay: ProjectOverlay,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Settings {
    /// File format version, `SETTINGS_FORMAT` when written by this build.
    pub format: u32,
    pub connection: Connection,
    #[serde(default)]
    pub projects: Vec<ProjectEntry>,
    /// Id of the project the app shows. `None` when no project is tracked.
    #[serde(default)]
    pub active_project: Option<String>,
    /// Default process profile of each process template: template id to profile id.
    #[serde(default)]
    pub process_defaults: BTreeMap<String, String>,
    /// The collection default: the profile of a project that nothing else resolves.
    #[serde(default)]
    pub default_profile_id: Option<String>,
    #[serde(default)]
    pub theme: Theme,
    /// Write a metadata-only trace of every request and response (diagnose mode).
    #[serde(default)]
    pub diagnose: bool,
    /// Keyring account (the server URL) of a token saved by 0.3, one per server. Set only by the
    /// migration, when there was exactly one connection, so the entry is that connection's;
    /// cleared once the token is moved to `Connection::token_key` or forgotten. Kept by the
    /// host across saves of the same connection. Host-only: never serialized, so neither the
    /// page nor `settings.json` sees it; the desktop file store keeps it in a file of its own.
    #[serde(skip)]
    #[ts(skip)]
    pub legacy_keyring_account: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            format: SETTINGS_FORMAT,
            connection: Connection::default(),
            projects: Vec::new(),
            active_project: None,
            process_defaults: BTreeMap::new(),
            default_profile_id: None,
            theme: Theme::default(),
            diagnose: false,
            legacy_keyring_account: None,
        }
    }
}

/// How a project's process profile was found (`resolve_profile`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProfileSource {
    /// Pinned on the project (`ProjectEntry::profile_id`).
    Pinned,
    /// The default for the project's process template (`Settings::process_defaults`).
    ProcessDefault,
    /// The collection default (`Settings::default_profile_id`).
    CollectionDefault,
}

/// The result of `resolve_profile`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub profile_id: String,
    pub source: ProfileSource,
}

/// The process profile `project` uses: the one pinned on it, else the default for its process
/// template, else the collection default. A candidate without a saved profile (`exists` false)
/// is skipped. `None` when no candidate exists.
pub fn resolve_profile(
    settings: &Settings,
    project: &ProjectEntry,
    exists: impl Fn(&str) -> bool,
) -> Option<Resolved> {
    let template = settings
        .process_defaults
        .get(&project.process_template_id)
        .filter(|_| !project.process_template_id.is_empty());
    [
        (project.profile_id.as_ref(), ProfileSource::Pinned),
        (template, ProfileSource::ProcessDefault),
        (
            settings.default_profile_id.as_ref(),
            ProfileSource::CollectionDefault,
        ),
    ]
    .into_iter()
    .find_map(|(id, source)| {
        id.filter(|id| exists(id)).map(|id| Resolved {
            profile_id: id.clone(),
            source,
        })
    })
}

/// Most lane teams of a project besides its primary team (`ProjectEntry::lane_teams`): six
/// lanes in all.
pub const MAX_LANE_TEAMS: usize = 5;

/// What a transport, a fetch or a detection is scoped to: the connection and one project.
/// Built from the settings for each call, never stored.
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Target {
    pub connection: Connection,
    /// Project name (URL segment). Empty: the collection only, e.g. to list its projects.
    pub project: String,
    /// Team name, trimmed. Empty: the whole project (detection reads the default team).
    pub team: String,
    /// More teams a fetch reads, one lane each (`lane_teams`: trimmed, once each, never `team`,
    /// at most `MAX_LANE_TEAMS`). Detection and history ignore them.
    pub lane_teams: Vec<String>,
}

impl Target {
    /// `project` on `connection`, no team: the whole project.
    pub fn new(connection: Connection, project: impl Into<String>) -> Self {
        Target {
            connection,
            project: project.into(),
            team: String::new(),
            lane_teams: Vec::new(),
        }
    }

    /// The collection only, no project.
    pub fn collection(connection: &Connection) -> Self {
        Target::new(connection.clone(), "")
    }

    /// Browser URL of a work item. Collection and project are percent-encoded.
    pub fn item_url(&self, id: u32) -> String {
        format!(
            "{}/{}/_workitems/edit/{id}",
            self.connection.token_key(),
            encode_segment(&self.project),
        )
    }
}

impl Settings {
    /// The active project, if it is tracked.
    pub fn active(&self) -> Option<&ProjectEntry> {
        let id = self.active_project.as_deref()?;
        self.projects.iter().find(|p| p.id == id)
    }

    /// Where the requests for `project` go.
    pub fn target(&self, project: &ProjectEntry) -> Target {
        Target {
            connection: self.connection.clone(),
            project: project.name.clone(),
            // Trimmed once here, so detection and fetch name the same team.
            team: project.team.trim().to_string(),
            lane_teams: lane_teams(&project.team, &project.lane_teams),
        }
    }

    /// Checks and normalises settings before they are saved: a valid connection, valid and
    /// unique project ids (a project without one gets its provisional id), valid names, teams
    /// and profile ids, and an active project that is tracked (otherwise the first one).
    pub fn normalized(mut self) -> Result<Settings, ValidationError> {
        self.format = SETTINGS_FORMAT;
        let c = &mut self.connection;
        c.server_url = validate_server_url(&c.server_url, c.allow_http)?;
        c.collection = validate_segment(&c.collection, "collection")?;
        c.api_version = c.api_version_or_default();
        c.ca_cert_path = c.ca_cert_path.trim().to_string();
        if c.auth == AuthKind::Entra && !is_services_host(&c.server_url) {
            return invalid(
                "Entra ID sign-in is for Azure DevOps Services (https://dev.azure.com) only. Use a personal access token for this server.",
            );
        }
        let mut seen = BTreeSet::new();
        for p in &mut self.projects {
            p.name = validate_segment(&p.name, "project")?;
            p.id = match p.id.trim() {
                "" => provisional_project_id(&p.name),
                id => id.to_ascii_lowercase(),
            };
            if !is_valid_id(&p.id) {
                return invalid(&format!("Invalid id for project {}.", p.name));
            }
            if !seen.insert(p.id.clone()) {
                return invalid(&format!("Project {} is listed twice.", p.name));
            }
            p.team = match p.team.trim() {
                "" => String::new(),
                t => validate_segment(t, "team")?,
            };
            for t in &p.lane_teams {
                if !t.trim().is_empty() {
                    validate_segment(t, "team")?;
                }
            }
            p.lane_teams = lane_teams(&p.team, &p.lane_teams);
            p.profile_id = normalize_profile_id(p.profile_id.take())?;
            p.process_template_id = p.process_template_id.trim().to_ascii_lowercase();
        }
        self.active_project = self
            .active_project
            .take()
            .map(|id| id.trim().to_ascii_lowercase());
        if self.active().is_none() {
            self.active_project = self.projects.first().map(|p| p.id.clone());
        }
        self.default_profile_id = normalize_profile_id(self.default_profile_id.take())?;
        for (template, profile) in std::mem::take(&mut self.process_defaults) {
            let template = template.trim().to_ascii_lowercase();
            if template.is_empty() {
                return invalid("A process default has no process template id.");
            }
            if let Some(profile) = normalize_profile_id(Some(profile))? {
                self.process_defaults.insert(template, profile);
            }
        }
        Ok(self)
    }
}

/// `lanes` trimmed, without empty names, `primary` or repeats (team names are compared in any
/// case, as the server does), the first `MAX_LANE_TEAMS` kept in order.
pub fn lane_teams(primary: &str, lanes: &[String]) -> Vec<String> {
    let primary = primary.trim().to_lowercase();
    let mut seen = BTreeSet::new();
    lanes
        .iter()
        .map(|t| t.trim())
        .filter(|t| !t.is_empty() && t.to_lowercase() != primary && seen.insert(t.to_lowercase()))
        .take(MAX_LANE_TEAMS)
        .map(str::to_string)
        .collect()
}

fn normalize_profile_id(id: Option<String>) -> Result<Option<String>, ValidationError> {
    match id.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some(id) if is_valid_id(id) => Ok(Some(id.to_string())),
        Some(_) => invalid("Invalid process profile id."),
    }
}

/// Whether `id` may name a project or a process profile, and so a file: 1 to 64 lowercase
/// ASCII letters, digits and `-`, and not a name Windows reserves for a device (`con`,
/// `nul`, `com1`, ...: such a file cannot be created there).
pub fn is_valid_id(id: &str) -> bool {
    !is_windows_device(id)
        && !id.is_empty()
        && id.len() <= MAX_ID_LEN
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}

/// Whether `id` is a Windows device name. Ids hold no `.`, so there is no extension to strip.
fn is_windows_device(id: &str) -> bool {
    matches!(id, "con" | "prn" | "aux" | "nul")
        || ((id.starts_with("com") || id.starts_with("lpt"))
            && id.len() == 4
            && matches!(id.as_bytes()[3], b'1'..=b'9'))
}

/// Provisional id of a project known by name only: `local-` and the 64-bit FNV-1a hash of the
/// lowercase name (project names are case-insensitive), so a name always gives the same id.
pub fn provisional_project_id(name: &str) -> String {
    let hash = name
        .trim()
        .to_lowercase()
        .bytes()
        .fold(0xcbf2_9ce4_8422_2325_u64, |h, b| {
            (h ^ u64::from(b)).wrapping_mul(0x0000_0100_0000_01b3)
        });
    format!("{PROVISIONAL_PREFIX}{hash:016x}")
}

/// Whether a project id is provisional: the project's GUID is not known yet.
pub fn is_provisional_id(id: &str) -> bool {
    id.starts_with(PROVISIONAL_PREFIX)
}

/// Percent-encodes one path segment (everything but RFC 3986 unreserved characters).
pub fn encode_segment(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

/// Normalised server URL without a trailing slash. HTTPS unless `allow_http` is set.
pub fn validate_server_url(raw: &str, allow_http: bool) -> Result<String, ValidationError> {
    let Ok(url) = url::Url::parse(raw.trim()) else {
        return invalid("Invalid server address (example: https://tfs.example.com/tfs).");
    };
    if url.host_str().is_none() {
        return invalid("Invalid server address.");
    }
    match url.scheme() {
        "https" => {}
        "http" if allow_http => {}
        "http" => {
            return invalid(
                "The server must use HTTPS (enable \"Allow plain HTTP\" for an intranet server).",
            )
        }
        _ => return invalid("The server address must start with https:// or http://."),
    }
    if !url.username().is_empty() || url.password().is_some() {
        return invalid("The server address must not contain credentials.");
    }
    if url.query().is_some() || url.fragment().is_some() {
        return invalid("The server address must not contain a query or fragment.");
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

/// Collection, project or team name: one path segment, no slashes. An encoded `.`, `/` or
/// `\` (`%2e`, `%2f`, `%5c`, any case) is refused too, in case a server decodes paths twice.
pub fn validate_segment(raw: &str, what: &str) -> Result<String, ValidationError> {
    let s = raw.trim();
    let lower = s.to_ascii_lowercase();
    if s.is_empty()
        || s.contains(['/', '\\', '?', '#'])
        || s == "."
        || s == ".."
        || ["%2e", "%2f", "%5c"].iter().any(|e| lower.contains(e))
        || s.chars().count() > 64
    {
        return invalid(&format!("Invalid {what} name."));
    }
    Ok(s.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn https_required_unless_allowed() {
        assert_eq!(
            validate_server_url("https://tfs.example.com/tfs/", false).unwrap(),
            "https://tfs.example.com/tfs"
        );
        assert!(validate_server_url("http://tfs.example.com", false).is_err());
        assert_eq!(
            validate_server_url("http://tfs.local:8080", true).unwrap(),
            "http://tfs.local:8080"
        );
        for bad in [
            "ftp://x.org",
            "x.org",
            "https://u:p@x.org",
            "https://x.org/?a=1",
            "",
        ] {
            assert!(validate_server_url(bad, true).is_err(), "{bad}");
        }
    }

    #[test]
    fn segments_reject_paths() {
        assert_eq!(
            validate_segment(" My Project ", "project").unwrap(),
            "My Project"
        );
        for bad in ["", "a/b", "..", "a?b", "%2e%2e", "a%2Fb", "%5C"] {
            assert!(validate_segment(bad, "project").is_err(), "{bad}");
        }
    }

    #[test]
    fn missing_optional_fields_get_defaults() {
        let s: Settings =
            serde_json::from_str(r#"{"format":2,"connection":{"server_url":"https://x.org"}}"#)
                .unwrap();
        let c = &s.connection;
        assert_eq!(
            (c.collection.as_str(), c.api_version.as_str(), c.allow_http),
            ("DefaultCollection", "7.1", false)
        );
        assert!(s.projects.is_empty() && s.active().is_none() && !s.diagnose);
    }

    #[test]
    fn auth_kinds_read_as_before_and_entra_round_trips() {
        let read = |auth: &str| {
            let json =
                format!(r#"{{"format":2,"connection":{{"server_url":"https://x.org"{auth}}}}}"#);
            serde_json::from_str::<Settings>(&json)
                .unwrap()
                .connection
                .auth
        };
        // Files written before 0.7: no `auth`, `pat` or `windows`.
        assert_eq!(read(""), AuthKind::Pat);
        assert_eq!(read(r#","auth":"pat""#), AuthKind::Pat);
        assert_eq!(read(r#","auth":"windows""#), AuthKind::Windows);
        assert_eq!(read(r#","auth":"entra""#), AuthKind::Entra);
        assert_eq!(
            serde_json::to_value(AuthKind::Entra).unwrap(),
            serde_json::json!("entra")
        );
    }

    #[test]
    fn entra_is_for_services_hosts_only_with_a_key_of_its_own() {
        let with = |server_url: &str| Settings {
            connection: Connection {
                server_url: server_url.into(),
                collection: "example-org".into(),
                auth: AuthKind::Entra,
                ..Connection::default()
            },
            ..Settings::default()
        };
        assert!(with("https://dev.azure.com").normalized().is_ok());
        assert!(with("https://example-org.visualstudio.com")
            .normalized()
            .is_ok());
        assert!(with("https://tfs.example.com/tfs").normalized().is_err());
        assert!(!is_services_host("http://dev.azure.com"));
        assert!(!is_services_host("https://dev.azure.com.example.com"));
        assert!(is_services_host("https://DEV.azure.com:443/"));
        assert!(is_services_host("https://example-org.visualstudio.com/"));
        for other in [
            "https://dev.azure.com:8443",
            "https://user@dev.azure.com",
            "https://evil.example.com\\x.visualstudio.com",
            "https://evil.example.com#x.visualstudio.com",
            "https://visualstudio.com",
            "https://a.b.visualstudio.com",
            "http://example-org.visualstudio.com",
            "https://127.0.0.1",
            "dev.azure.com",
        ] {
            assert!(!is_services_host(other), "{other}");
        }
        let c = with("https://dev.azure.com").connection;
        assert_eq!(
            c.entra_token_key(),
            "entra:https://dev.azure.com/example-org"
        );
        assert_ne!(c.entra_token_key(), c.token_key());
    }

    #[test]
    fn lane_teams_load_empty_and_are_normalized() {
        // Settings written before 0.7 have no lane teams.
        let s: Settings = serde_json::from_str(
            r#"{"format":2,"connection":{"server_url":"https://x.org"},
                "projects":[{"id":"p","name":"P","team":"Team A"}],"active_project":"p"}"#,
        )
        .unwrap();
        assert!(s.active().unwrap().lane_teams.is_empty());
        assert!(s.target(s.active().unwrap()).lane_teams.is_empty());
        let mut s = s;
        s.projects[0].lane_teams = [" Team B ", "team a", "", "TEAM B", "C", "D", "E", "F", "G"]
            .map(str::to_string)
            .to_vec();
        let s = s.normalized().unwrap();
        let p = s.active().unwrap();
        // Trimmed, no primary team, once each in any case, at most MAX_LANE_TEAMS, in order.
        assert_eq!(p.lane_teams, ["Team B", "C", "D", "E", "F"]);
        assert_eq!(s.target(p).lane_teams, p.lane_teams);
        let mut bad = s.clone();
        bad.projects[0].lane_teams = vec!["a/b".into()];
        assert!(bad.normalized().is_err());
    }

    fn project(pinned: Option<&str>, template: &str) -> ProjectEntry {
        ProjectEntry {
            id: "p".into(),
            name: "P".into(),
            team: String::new(),
            lane_teams: Vec::new(),
            profile_id: pinned.map(str::to_string),
            process_template_id: template.into(),
            overlay: ProjectOverlay::default(),
        }
    }

    #[test]
    fn profile_resolution_order_is_pinned_then_process_default_then_collection_default() {
        let settings = Settings {
            process_defaults: BTreeMap::from([("tpl".to_string(), "by-process".to_string())]),
            default_profile_id: Some("collection".into()),
            ..Settings::default()
        };
        let all = |_: &str| true;
        let got = |p: &ProjectEntry, exists: &dyn Fn(&str) -> bool| {
            resolve_profile(&settings, p, exists).map(|r| (r.profile_id, r.source))
        };
        let pinned = project(Some("own"), "tpl");
        assert_eq!(
            got(&pinned, &all),
            Some(("own".into(), ProfileSource::Pinned))
        );
        assert_eq!(
            got(&project(None, "tpl"), &all),
            Some(("by-process".into(), ProfileSource::ProcessDefault))
        );
        for unknown_process in ["", "other"] {
            assert_eq!(
                got(&project(None, unknown_process), &all),
                Some(("collection".into(), ProfileSource::CollectionDefault))
            );
        }
        // A candidate without a saved profile is skipped.
        assert_eq!(
            got(&pinned, &|id| id != "own"),
            Some(("by-process".into(), ProfileSource::ProcessDefault))
        );
        assert_eq!(
            got(&pinned, &|id| id == "collection"),
            Some(("collection".into(), ProfileSource::CollectionDefault))
        );
        assert_eq!(got(&pinned, &|_| false), None);
    }
}
