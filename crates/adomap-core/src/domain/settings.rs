//! User settings and validation; tokens are never stored here (keyring only).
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum AuthKind {
    #[default]
    Pat,
    /// Azure DevOps Server only. Experimental.
    Windows,
    /// Azure DevOps Services only (`is_services_host`); older builds cannot read settings that use it.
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

const PROVISIONAL_PREFIX: &str = "local-";
/// Longest id of a project or a process profile. Ids name files, so they stay short.
const MAX_ID_LEN: usize = 64;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Connection {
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
    #[serde(default)]
    pub ca_cert_path: String,
    /// Optional HTTP SPN override for Windows integrated (Negotiate) sign-in when the server URL uses an alias.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub kerberos_spn: Option<String>,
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
            kerberos_spn: None,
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

#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
pub struct ProjectOverlay {
    #[serde(default)]
    pub wiql_filter: String,
    #[serde(default)]
    pub area_path: String,
    #[serde(default)]
    pub hidden_types: Vec<String>,
    #[serde(default)]
    pub hidden_states: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum PaceUnit {
    Points,
    Count,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct ProjectEntry {
    /// Lowercase project GUID (or provisional `local-...` id) that names the cache file; when learned, update `active_project` and drop the provisional cache.
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub team: String,
    #[serde(default)]
    pub lane_teams: Vec<String>,
    #[serde(default)]
    pub profile_id: Option<String>,
    #[serde(default)]
    pub process_template_id: String,
    #[serde(default)]
    pub overlay: ProjectOverlay,
    #[serde(default)]
    pub team_units: BTreeMap<String, PaceUnit>,
    /// The profile it was pinned to before it went back to the one of its process.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub previous_profile_id: Option<String>,
    /// New on a process that had a profile and projects with other ones, and nobody has chosen yet
    /// between the process profile and a copy. Only the host sets it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[ts(as = "Option<bool>", optional)]
    pub ask_profile: bool,
    /// Types of levels that the team hides and somebody chose to show in this project. They are not
    /// asked about again until the project hides them.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<String>>", optional)]
    pub shown_types: Vec<String>,
}

impl ProjectEntry {
    /// What the project hides was decided later.
    pub fn tidy_shown_types(&mut self) {
        let hidden = &self.overlay.hidden_types;
        self.shown_types.retain(|t| !hidden.contains(t));
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Settings {
    pub format: u32,
    pub connection: Connection,
    #[serde(default)]
    pub projects: Vec<ProjectEntry>,
    #[serde(default)]
    pub active_project: Option<String>,
    #[serde(default)]
    pub process_defaults: BTreeMap<String, String>,
    #[serde(default)]
    pub default_profile_id: Option<String>,
    #[serde(default)]
    pub theme: Theme,
    #[serde(default)]
    pub diagnose: bool,
    /// Keyring account from 0.3 (one per server); host-only (never serialized), cleared once migrated or forgotten.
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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProfileSource {
    Pinned,
    ProcessDefault,
    CollectionDefault,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resolved {
    pub profile_id: String,
    pub source: ProfileSource,
}

/// Resolution order: pinned, then process default, then collection default; skips missing profiles.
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

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Target {
    pub connection: Connection,
    pub project: String,
    pub team: String,
    pub lane_teams: Vec<String>,
    /// Sign-in marker when the request started (0 if the host has none). Isolates shared reads across accounts and is never derived from a credential.
    pub sign_in: u64,
}

impl Target {
    pub fn new(connection: Connection, project: impl Into<String>) -> Self {
        Target {
            connection,
            project: project.into(),
            team: String::new(),
            lane_teams: Vec::new(),
            sign_in: 0,
        }
    }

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
    pub fn active(&self) -> Option<&ProjectEntry> {
        let id = self.active_project.as_deref()?;
        self.projects.iter().find(|p| p.id == id)
    }

    pub fn target(&self, project: &ProjectEntry) -> Target {
        Target {
            connection: self.connection.clone(),
            project: project.name.clone(),
            // Trimmed once here, so detection and fetch name the same team.
            team: project.team.trim().to_string(),
            lane_teams: lane_teams(&project.team, &project.lane_teams),
            sign_in: 0,
        }
    }

    pub fn normalized(mut self) -> Result<Settings, ValidationError> {
        self.format = SETTINGS_FORMAT;
        let c = &mut self.connection;
        c.server_url = validate_server_url(&c.server_url, c.allow_http)?;
        c.collection = validate_segment(&c.collection, "collection")?;
        c.api_version = c.api_version_or_default();
        c.ca_cert_path = c.ca_cert_path.trim().to_string();
        if c.auth == AuthKind::Windows {
            c.kerberos_spn =
                checked_kerberos_spn(c.kerberos_spn.as_deref(), &c.server_url, c.allow_http)?;
        }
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
            p.previous_profile_id = normalize_profile_id(p.previous_profile_id.take())?;
            p.process_template_id = p.process_template_id.trim().to_ascii_lowercase();
            p.tidy_shown_types();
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

/// Trimmed, deduplicated (case-insensitive, as on the server), excluding `primary`, capped at `MAX_LANE_TEAMS`.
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

/// Ids hold no `.`, so there is no extension to strip.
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

const MAX_SPN_LEN: usize = 255;

/// Validates an optional Kerberos SPN (`HTTP/<host>[:<port>]`); returns `Ok(None)` when empty.
pub fn validate_kerberos_spn(raw: &str) -> Result<Option<String>, ValidationError> {
    let s = raw.trim();
    if s.is_empty() {
        return Ok(None);
    }
    if is_http_spn(s) {
        Ok(Some(s.to_string()))
    } else {
        invalid("Invalid Kerberos service principal (example: HTTP/tfs.example.com or HTTP/tfs.example.com:8080).")
    }
}

/// Validates an optional SPN and enforces the same-domain rule against `server_url` so tickets are never requested for an unrelated service.
pub fn checked_kerberos_spn(
    raw: Option<&str>,
    server_url: &str,
    allow_http: bool,
) -> Result<Option<String>, ValidationError> {
    let Some(spn) = raw.map(validate_kerberos_spn).transpose()?.flatten() else {
        return Ok(None);
    };
    let server = validate_server_url(server_url, allow_http)?;
    let url = url::Url::parse(&server).ok();
    let Some(host) = url.as_ref().and_then(url::Url::host_str) else {
        return invalid(SPN_OTHER_DOMAIN);
    };
    check_kerberos_spn_host(&spn, host)?;
    Ok(Some(spn))
}

const SPN_OTHER_DOMAIN: &str =
    "The Kerberos service principal must name the server's host or another host in the same domain.";

/// Requires the SPN host to match `server_host` or share a multi-label parent domain (IP literals refused), preventing tickets for unrelated services.
pub fn check_kerberos_spn_host(spn: &str, server_host: &str) -> Result<(), ValidationError> {
    let server = match url::Host::parse(server_host) {
        Ok(url::Host::Domain(d)) => d.strip_suffix('.').unwrap_or(&d).to_ascii_lowercase(),
        Ok(_) => return invalid(
            "A Kerberos service principal cannot be used when the server address is an IP address.",
        ),
        Err(_) => return invalid(SPN_OTHER_DOMAIN),
    };
    let spn_host = spn
        .strip_prefix("HTTP/")
        .and_then(|rest| rest.split(':').next())
        .unwrap_or_default()
        .to_ascii_lowercase();
    let parent = |h: &str| h.split_once('.').map(|(_, p)| p.to_string());
    let same_domain = parent(&server)
        .filter(|p| p.contains('.'))
        .is_some_and(|p| parent(&spn_host).as_deref() == Some(p.as_str()));
    if spn_host == server || same_domain {
        Ok(())
    } else {
        invalid(SPN_OTHER_DOMAIN)
    }
}

fn is_http_spn(s: &str) -> bool {
    let Some(rest) = s.strip_prefix("HTTP/").filter(|_| s.len() <= MAX_SPN_LEN) else {
        return false;
    };
    let (host, port) = match rest.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (rest, None),
    };
    let label_ok = |l: &str| {
        !l.is_empty()
            && l.len() <= 63
            && !l.starts_with('-')
            && !l.ends_with('-')
            && l.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    let port_ok = |p: &str| {
        !p.is_empty()
            && !p.starts_with('0')
            && p.len() <= 5
            && p.bytes().all(|b| b.is_ascii_digit())
            && p.parse::<u16>().is_ok_and(|n| n > 0)
    };
    host.split('.').all(label_ok) && port.is_none_or(port_ok)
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

    #[test]
    fn kerberos_spn_is_optional_and_validated() {
        let s: Settings =
            serde_json::from_str(r#"{"format":2,"connection":{"server_url":"https://x.org"}}"#)
                .unwrap();
        assert_eq!(s.connection.kerberos_spn, None);
        let json = serde_json::to_value(&s.connection).unwrap();
        assert!(json.get("kerberos_spn").is_none(), "{json}");
        for (raw, expected) in [
            ("", None),
            ("  ", None),
            ("HTTP/tfs.example.com", Some("HTTP/tfs.example.com")),
            (" HTTP/tfs01 ", Some("HTTP/tfs01")),
            (
                "HTTP/tfs.example.com:8080",
                Some("HTTP/tfs.example.com:8080"),
            ),
            (
                "HTTP/tfs-01.example.com:443",
                Some("HTTP/tfs-01.example.com:443"),
            ),
        ] {
            assert_eq!(
                validate_kerberos_spn(raw).unwrap().as_deref(),
                expected,
                "{raw}"
            );
        }
        let long = format!("HTTP/{}.example.com", ["a"; 130].join("."));
        for bad in [
            "tfs.example.com",
            "http/tfs.example.com",
            "HOST/tfs.example.com",
            "HTTP@tfs.example.com",
            "HTTP/",
            "HTTP/tfs example.com",
            "HTTP/tfs\n.example.com",
            "HTTP/tfs..example.com",
            "HTTP/-tfs.example.com",
            "HTTP/tfs.example.com:",
            "HTTP/tfs.example.com:0",
            "HTTP/tfs.example.com:65536",
            "HTTP/tfs.example.com:+80",
            "HTTP/tfs.example.com@",
            "HTTP/tfs.example.com@EXAMPLE.COM",
            "HTTP/tfs.example.com:443@EXAMPLE.COM",
            "HTTP/tfs.example.com:080",
            "HTTP/tfs.example.com@A@B",
            "HTTP/tfs.example.com/x",
            "HTTP/[::1]",
            "HTTP/tfs.example.com:80:80",
            "HTTP/t\u{e9}.example.com",
            long.as_str(),
        ] {
            assert!(validate_kerberos_spn(bad).is_err(), "{bad}");
        }
        let with = |spn: &str| Settings {
            connection: Connection {
                server_url: "https://tfs.example.com".into(),
                auth: AuthKind::Windows,
                kerberos_spn: Some(spn.into()),
                ..Connection::default()
            },
            ..Settings::default()
        };
        let s = with(" HTTP/tfs.example.com ").normalized().unwrap();
        assert_eq!(
            s.connection.kerberos_spn.as_deref(),
            Some("HTTP/tfs.example.com")
        );
        let json = serde_json::to_value(&s.connection).unwrap();
        assert_eq!(json["kerberos_spn"], "HTTP/tfs.example.com");
        assert_eq!(
            with(" ").normalized().unwrap().connection.kerberos_spn,
            None
        );
        assert!(with("HTTP/tfs example").normalized().is_err());
        assert!(with("HTTP/other.org").normalized().is_err());
        let mut pat = with(" not an spn ");
        pat.connection.auth = AuthKind::Pat;
        assert_eq!(
            pat.normalized().unwrap().connection.kerberos_spn.as_deref(),
            Some(" not an spn ")
        );
    }

    #[test]
    fn kerberos_spn_names_the_server_host_or_its_domain() {
        let check = |spn: &str, host: &str| check_kerberos_spn_host(spn, host).is_ok();
        let server = "tfs.corp.example.com";
        for ok in [
            "HTTP/tfs.corp.example.com",
            "HTTP/TFS.Corp.Example.COM",
            "HTTP/tfs.corp.example.com:8080",
            "HTTP/x.corp.example.com",
            "HTTP/x.corp.example.com:443",
        ] {
            assert!(check(ok, server), "{ok}");
        }
        for bad in [
            "HTTP/example.com",
            "HTTP/corp.example.com",
            "HTTP/other.org",
            "HTTP/a.x.corp.example.com",
            "HTTP/x.corp.example.com.evil.org",
            "HTTP/xcorp.example.com",
            "HTTP/x.other.example.com",
        ] {
            assert!(!check(bad, server), "{bad}");
        }
        assert!(check("HTTP/tfs.local", "tfs.local"));
        assert!(check("HTTP/TFS.local:8080", "tfs.local"));
        assert!(!check("HTTP/x.local", "tfs.local"));
        assert!(!check("HTTP/local", "tfs.local"));
        assert!(check("HTTP/tfs01", "tfs01"));
        assert!(!check("HTTP/tfs02", "tfs01"));
        assert!(check("HTTP/x.corp.example.com", "tfs.corp.example.com."));
        assert!(!check(
            "HTTP/tfs.corp.example.com",
            "tfs.corp.example.com.."
        ));
        for ip in ["192.168.122.50", "[::1]", "[fe80::1]"] {
            let err = check_kerberos_spn_host("HTTP/tfs.corp.example.com", ip).unwrap_err();
            assert!(err.0.contains("IP address"), "{ip}: {}", err.0);
        }
        let spn = "HTTP/x.other.org";
        let err = check_kerberos_spn_host(spn, server).unwrap_err();
        assert!(!err.0.contains("other.org"), "{}", err.0);
        let checked = |spn: &str, url: &str| checked_kerberos_spn(Some(spn), url, false);
        assert_eq!(
            checked(
                " HTTP/x.corp.example.com ",
                "https://tfs.corp.example.com/tfs"
            )
            .unwrap(),
            Some("HTTP/x.corp.example.com".into())
        );
        assert_eq!(checked("", "https://192.168.122.50/tfs").unwrap(), None);
        assert!(checked("HTTP/tfs.corp.example.com", "https://192.168.122.50/tfs").is_err());
        assert!(checked("HTTP/tfs.corp.example.com", "not a url").is_err());
        assert!(checked(
            "HTTP/tfs.corp.example.com",
            "https://u:p@tfs.corp.example.com"
        )
        .is_err());
        assert!(checked("HTTP/tfs.corp.example.com", "http://tfs.corp.example.com").is_err());
        assert!(checked_kerberos_spn(
            Some("HTTP/tfs.corp.example.com"),
            "http://tfs.corp.example.com",
            true
        )
        .is_ok());
        assert!(checked("HOST/tfs.corp.example.com", "https://tfs.corp.example.com").is_err());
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
            team_units: Default::default(),
            previous_profile_id: None,
            ask_profile: false,
            shown_types: vec![],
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
