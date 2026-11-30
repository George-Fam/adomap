//! How `fetch` and `discovery` talk to the server. They depend on this trait only, so they are
//! tested with a fake `Transport` serving hand-written JSON; `http.rs` is the real one.
use std::future::Future;

use crate::domain::error::AppError;

/// URL prefix a resource lives under.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    /// `{server}/{collection}/_apis/...`
    Collection,
    /// `{server}/{collection}/{project}/_apis/...`
    Project,
    /// `{server}/{collection}/{project}/{team}/_apis/...`
    Team(String),
}

/// The only endpoints the app may `POST` to. Both are queries; neither changes server data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostEndpoint {
    /// `{project}/_apis/wit/wiql`: returns IDs only.
    Wiql,
    /// `{project}/_apis/wit/workitemsbatch`: at most 200 IDs per call.
    WorkItemsBatch,
}

pub trait Transport: Send + Sync {
    /// `GET {scope}/_apis/{resource}?{query}&api-version=...`. `resource` has no leading slash,
    /// e.g. `wit/workitemtypes`. Path segments in `resource` are already percent-encoded by
    /// the caller; query values are encoded by the transport. Returns the response body.
    fn get(
        &self,
        scope: &Scope,
        resource: &str,
        query: &[(&str, &str)],
    ) -> impl Future<Output = Result<Vec<u8>, AppError>> + Send;

    /// `POST` a JSON body to one of the allowed endpoints. Returns the response body.
    fn post(
        &self,
        endpoint: PostEndpoint,
        body: &serde_json::Value,
    ) -> impl Future<Output = Result<Vec<u8>, AppError>> + Send;
}
