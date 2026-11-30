//! Mock Azure DevOps Server serving `tools/scenario/scenario.json`, for tests and manual runs.
//!
//! It encodes our assumptions about the server's REST API, written independently of the app's
//! `wire.rs` (it must not import the app), so the two cannot share the same mistake silently.
//! Endpoint shapes are unverified until checked against the VM (see `docs/PLAN.md`).
//!
//! Contract (wave 0). Bodies are filled by the mock worker; signatures change only via `architect`.

/// The bundled synthetic scenario.
pub const SCENARIO: &str = include_str!("../../scenario/scenario.json");

#[derive(Debug, Clone)]
pub struct Options {
    /// Serve HTTPS with a certificate from a CA generated at start (see `MockServer::ca_pem`).
    pub tls: bool,
    /// Accepted PAT (HTTP Basic, any user name). `None`: no authentication required.
    pub pat: Option<String>,
    /// Highest accepted `api-version` (e.g. "7.1"). Higher ones get the server's version error.
    pub max_api_version: String,
    /// Serve the scenario without its dependency links (the target team's data has none).
    pub without_dependencies: bool,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            tls: false,
            pat: None,
            max_api_version: "7.1".into(),
            without_dependencies: false,
        }
    }
}

/// One request the mock received, for assertions such as the read-only allowlist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recorded {
    pub method: String,
    /// Path and query, e.g. `/DefaultCollection/Atlas/_apis/wit/wiql?api-version=7.1`.
    pub path_and_query: String,
}

/// A running mock. Stops when dropped.
pub struct MockServer {
    /// Server root to put in the app's settings, e.g. `https://127.0.0.1:41234`.
    pub base_url: String,
    /// PEM of the generated CA when `tls` is set, for the app's `ca_cert_path`.
    pub ca_pem: Option<String>,
}

impl MockServer {
    /// Starts on `127.0.0.1` with a free port. `scenario` is the JSON text (e.g. `SCENARIO`).
    pub async fn start(scenario: &str, options: Options) -> MockServer {
        let _ = (scenario, options);
        unimplemented!("wave 1: mock worker")
    }

    /// Every request received so far, in order.
    pub fn requests(&self) -> Vec<Recorded> {
        unimplemented!("wave 1: mock worker")
    }
}
