//! Written independently of the app's `wire.rs` (must not import the app) so the two cannot
//! share the same mistake silently. Unchecked REST shapes are marked `UNVERIFIED` in `server.rs`.

pub mod negotiate;
mod server;
mod tls;
mod util;

pub use server::link_loop;

use std::sync::{Arc, Mutex};

pub const SCENARIO: &str = include_str!("../../scenario/scenario.json");

#[derive(Debug, Clone)]
pub struct Options {
    pub tls: bool,
    pub pat: Option<String>,
    pub max_api_version: String,
    pub without_dependencies: bool,
    pub bearer: Option<String>,
    /// Matches `Origin` exactly (never `*`) and answers its `OPTIONS` preflight without credentials; other origins get no CORS headers.
    pub cors_origin: Option<String>,
    pub print_requests: bool,
    pub fixed_dates: bool,
    pub throttle_first: usize,
    /// Serve a scenario whose Predecessor and Successor links form a loop, which a real server refuses.
    pub allow_link_loops: bool,
    /// Answers 401 to every path that contains this, as for a token without that scope.
    pub refuse_path: Arc<Mutex<Option<String>>>,
    pub process_model: ProcessModel,
    /// Every team is new, so it hides the levels that the scenario marks `hiddenForNewTeam`.
    pub new_team: bool,
    /// Served instead of the scenario's `process` (same shape) by every route that describes the
    /// process, from the next request on: a change of the process while the app runs.
    pub changed_process: Arc<Mutex<Option<serde_json::Value>>>,
}

/// How the server answers for the process itself (`work/processes`).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum ProcessModel {
    #[default]
    Inherited,
    /// Lists the processes, but answers 404 for each; projects do not name the id of theirs.
    Xml,
    /// Refuses the routes without `-preview`, as Microsoft documents for older servers. UNVERIFIED.
    PreviewOnly,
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
            allow_link_loops: false,
            refuse_path: Arc::default(),
            process_model: ProcessModel::default(),
            new_team: false,
            changed_process: Arc::default(),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Recorded {
    pub method: String,
    pub path_and_query: String,
}

pub struct MockServer {
    pub base_url: String,
    pub ca_pem: Option<String>,
    log: Arc<Mutex<Vec<Recorded>>>,
    task: tokio::task::JoinHandle<()>,
}

impl MockServer {
    pub async fn start(scenario: &str, options: Options) -> MockServer {
        Self::start_on(scenario, options, 0).await
    }

    pub async fn start_on(scenario: &str, options: Options, port: u16) -> MockServer {
        server::start(scenario, options, port).await
    }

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
