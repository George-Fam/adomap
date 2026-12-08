//! User settings and validation of what they type. The token is never part of these.
use std::fmt;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

#[derive(Debug, Clone, PartialEq)]
pub struct ValidationError(pub String);

impl fmt::Display for ValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for ValidationError {}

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

/// How the app authenticates. Only `Pat` is implemented so far.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum AuthKind {
    /// Personal access token sent as HTTP Basic auth.
    #[default]
    Pat,
    /// Windows integrated authentication (NTLM or Kerberos). Experimental, not implemented yet.
    Windows,
}

fn default_collection() -> String {
    "DefaultCollection".into()
}

/// Default REST `api-version`: 7.1 is the highest accepted by the primary target (Azure DevOps Server 25H2).
fn default_api_version() -> String {
    "7.1".into()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct Settings {
    /// Server root including any virtual directory, e.g. `https://tfs.example.com/tfs`.
    pub server_url: String,
    #[serde(default = "default_collection")]
    pub collection: String,
    pub project: String,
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
    #[serde(default)]
    pub theme: Theme,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            server_url: String::new(),
            collection: default_collection(),
            project: String::new(),
            auth: AuthKind::default(),
            api_version: default_api_version(),
            allow_http: false,
            ca_cert_path: String::new(),
            theme: Theme::default(),
        }
    }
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

impl Settings {
    /// Browser URL of a work item. Collection and project are percent-encoded.
    pub fn item_url(&self, id: u32) -> String {
        format!(
            "{}/{}/{}/_workitems/edit/{id}",
            self.server_url.trim_end_matches('/'),
            encode_segment(&self.collection),
            encode_segment(&self.project),
        )
    }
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
            serde_json::from_str(r#"{"server_url":"https://x.org","project":"p"}"#).unwrap();
        assert_eq!(
            (s.collection.as_str(), s.api_version.as_str(), s.allow_http),
            ("DefaultCollection", "7.1", false)
        );
    }
}
