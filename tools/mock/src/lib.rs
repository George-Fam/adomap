//! Mock Azure DevOps Server serving `tools/scenario/scenario.json`, for tests and manual runs.
//!
//! It encodes our assumptions about the server's REST API, written independently of the app's
//! `wire.rs` (it must not import the app), so the two cannot share the same mistake silently.
//! Endpoint shapes were partly checked against an Azure DevOps Server 25H2 VM (issue #15); see
//! the `UNVERIFIED` marks in `server.rs` for the rest.
//!
//! The public signatures are fixed by the `architect`; `start_on` is an additive helper for the CLI,
//! and `negotiate` an additive stub for the client's Negotiate handshake (issue #7).

pub mod negotiate;
mod server;
mod tls;
mod util;

use std::sync::{Arc, Mutex};

/// The bundled synthetic scenario.
pub const SCENARIO: &str = include_str!("../../scenario/scenario.json");

#[derive(Debug, Clone)]
pub struct Options {
    /// Serve HTTPS with a certificate from a CA generated at start (see `MockServer::ca_pem`).
    pub tls: bool,
    /// Accepted PAT (HTTP Basic, any user name). `None`: no authentication required.
    pub pat: Option<String>,
    /// Latest `api-version` (e.g. "7.2"), in preview: accepted only with `-preview`. Higher ones
    /// get the server's out-of-range error, lower ones and none at all are accepted.
    pub max_api_version: String,
    /// Serve the scenario without its dependency links (the target team's data has none).
    pub without_dependencies: bool,
    /// Accepted Bearer token (`Authorization: Bearer <token>`, as the web extension sends the
    /// host's token). Accepted alongside `pat` when both are set. Dev and test only.
    pub bearer: Option<String>,
    /// CORS, off by default. When set, a request whose `Origin` is exactly this origin (e.g.
    /// `http://localhost:5173`) gets `Access-Control-Allow-Origin` with that origin (never `*`),
    /// and its `OPTIONS` preflight is answered without credentials. Other origins get no CORS
    /// headers. Dev and test only.
    pub cors_origin: Option<String>,
    /// Print `request: <METHOD> <path and query>` to stdout for each request (never a header),
    /// so a test driving the binary can check the requests like `MockServer::requests`.
    pub print_requests: bool,
    /// Serve the scenario's dates as written. When unset, every date the mock serves is shifted
    /// by one whole number of days so that the scenario's newest `changedDate` falls within the last 24 hours
    /// (see `shift_dates`). `Options::default()` sets it, so tests see the file's literal dates;
    /// the binary clears it unless given `--fixed-dates`.
    pub fixed_dates: bool,
    /// Answer the first this many authorized requests with `429 Too Many Requests` and
    /// `Retry-After: 1`, as a throttling server does. 0 (the default): never. Dev and test only.
    pub throttle_first: usize,
}

impl Default for Options {
    fn default() -> Self {
        Options {
            tls: false,
            pat: None,
            max_api_version: "7.2".into(),
            without_dependencies: false,
            bearer: None,
            cors_origin: None,
            print_requests: false,
            fixed_dates: true,
            throttle_first: 0,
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
    log: Arc<Mutex<Vec<Recorded>>>,
    task: tokio::task::JoinHandle<()>,
}

impl MockServer {
    /// Starts on `127.0.0.1` with a free port. `scenario` is the JSON text (e.g. `SCENARIO`).
    /// Panics on an invalid scenario or when the port cannot be bound (test tool).
    pub async fn start(scenario: &str, options: Options) -> MockServer {
        Self::start_on(scenario, options, 0).await
    }

    /// Like `start`, on a given port (`0`: any free port).
    pub async fn start_on(scenario: &str, options: Options, port: u16) -> MockServer {
        server::start(scenario, options, port).await
    }

    /// Every request received so far, in order.
    pub fn requests(&self) -> Vec<Recorded> {
        self.log.lock().unwrap().clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

#[cfg(test)]
mod tests;
