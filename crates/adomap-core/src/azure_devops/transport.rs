//! How `fetch` and `discovery` talk to the server. They depend on this trait only, so they are
//! tested with a fake `Transport` serving hand-written JSON. The hosts implement it:
//! `crates/adomap-app/src/infra/azure_devops/http.rs` (native) and `adomap-wasm` (browser `fetch`).
//!
//! Every implementation applies the rules in `super::request`, `check_allowed` first.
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

/// `Send` on native targets, where the desktop app runs the futures on a multi-threaded
/// runtime. Nothing on `wasm32`: browser futures (`JsFuture`) are `!Send`.
#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSend: Send {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Send + ?Sized> MaybeSend for T {}
#[cfg(target_arch = "wasm32")]
pub trait MaybeSend {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSend for T {}

/// `Sync` on native targets, nothing on `wasm32` (see `MaybeSend`).
#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSync: Sync {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Sync + ?Sized> MaybeSync for T {}
#[cfg(target_arch = "wasm32")]
pub trait MaybeSync {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSync for T {}

/// `Send + Sync` on native targets; no thread bounds on `wasm32`.
pub trait Transport: MaybeSend + MaybeSync {
    /// `GET {scope}/_apis/{resource}?{query}&api-version=...`. `resource` has no leading slash,
    /// e.g. `wit/workitemtypes`. Path segments in `resource` are already percent-encoded by
    /// the caller; query values are encoded by the transport. Returns the response body.
    fn get(
        &self,
        scope: &Scope,
        resource: &str,
        query: &[(&str, &str)],
    ) -> impl Future<Output = Result<Vec<u8>, AppError>> + MaybeSend;

    /// `POST` a JSON body to one of the allowed endpoints. Returns the response body.
    fn post(
        &self,
        endpoint: PostEndpoint,
        body: &serde_json::Value,
    ) -> impl Future<Output = Result<Vec<u8>, AppError>> + MaybeSend;
}
