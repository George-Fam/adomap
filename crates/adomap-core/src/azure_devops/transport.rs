//! Every `Transport` implementation must apply the rules in `super::request`, `check_allowed` first.
use std::future::Future;

use crate::domain::error::AppError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Scope {
    Collection,
    Project,
    Team(String),
}

/// The only endpoints the app may `POST` to. Both are queries; neither changes server data.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostEndpoint {
    Wiql,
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

#[cfg(not(target_arch = "wasm32"))]
pub trait MaybeSync: Sync {}
#[cfg(not(target_arch = "wasm32"))]
impl<T: Sync + ?Sized> MaybeSync for T {}
#[cfg(target_arch = "wasm32")]
pub trait MaybeSync {}
#[cfg(target_arch = "wasm32")]
impl<T: ?Sized> MaybeSync for T {}

pub trait Transport: MaybeSend + MaybeSync {
    /// Path segments in `resource` are already percent-encoded by the caller (no leading slash);
    /// query values are encoded by the transport.
    fn get(
        &self,
        scope: &Scope,
        resource: &str,
        query: &[(&str, &str)],
    ) -> impl Future<Output = Result<Vec<u8>, AppError>> + MaybeSend;

    /// `get` for a route that the server has only in preview.
    fn get_preview(
        &self,
        scope: &Scope,
        resource: &str,
        query: &[(&str, &str)],
    ) -> impl Future<Output = Result<Vec<u8>, AppError>> + MaybeSend {
        self.get(scope, resource, query)
    }

    fn post(
        &self,
        endpoint: PostEndpoint,
        body: &serde_json::Value,
    ) -> impl Future<Output = Result<Vec<u8>, AppError>> + MaybeSend;
}
