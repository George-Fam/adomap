//! The browser side (`wasm32` only): `fetch` as a `Backend`, and the `wasm-bindgen` exports.
//!
//! `fetch` gets exactly `AllowedRequest::method()` and `AllowedRequest::url()`, with
//! `mode: "same-origin"` (`mode: "cors"` only from a Marketplace CDN page to Azure DevOps
//! Services, `transport::fetch_mode`), `redirect: "manual"`, `credentials: "omit"`, `cache: "no-store"`, no
//! referrer and a timeout where `AbortSignal.timeout` exists. The token comes from the host's
//! `get_token` callback for each request and is never stored, logged or put in an error.
//!
//! Throttling waits (`request::execute`) use `setTimeout` through a `Promise`; the
//! `Retry-After` and `X-RateLimit-*` headers are read from the response (on a cross-origin one,
//! only where the server exposes them).
//!
//! Origin check (`page_origin`): in a page or worker the server must be `location.origin`, or
//! Azure DevOps Services from a Marketplace CDN page (`transport::check_page_origin`).
//! Only where there is no `location` and `process.versions.node` is set (Node, for tests) is
//! there no page origin to compare with; any other case fails closed.
use std::time::Duration;

use adomap_core::azure_devops::request::{network_error, AllowedRequest, NetworkFailure};
use adomap_core::azure_devops::throttle::{RateHeaders, Reply};
use adomap_core::domain::error::{AppError, ErrorCode};
use adomap_core::domain::secret::Secret;
use js_sys::{Function, Promise, Reflect, Uint8Array};
use wasm_bindgen::prelude::wasm_bindgen;
use wasm_bindgen::{JsCast, JsValue};
use wasm_bindgen_futures::JsFuture;
use web_sys::{
    AbortSignal, Headers, ReferrerPolicy, RequestCache, RequestCredentials, RequestInit,
    RequestMode, RequestRedirect, Response,
};

use crate::api;
use crate::transport::{fetch_mode, request_headers, Backend, FetchMode, PageOrigin};

/// Same bound as the desktop transport's whole-request timeout.
const REQUEST_TIMEOUT_MS: u32 = 60_000;

/// Calls the host for tokens and `fetch` for requests.
struct BrowserBackend {
    get_token: Function,
    /// `location.origin` (`page_origin`), for `fetch_mode`.
    page: Option<String>,
}

/// The message of `err`, raw (`network_error` redacts it), if it is an `Error`.
fn js_detail(err: &JsValue) -> String {
    err.dyn_ref::<js_sys::Error>()
        .map(|e| String::from(e.message()))
        .unwrap_or_default()
}

fn is_timeout(err: &JsValue) -> bool {
    err.dyn_ref::<js_sys::Error>()
        .is_some_and(|e| e.name() == "TimeoutError" || e.name() == "AbortError")
}

/// A timeout when `err` is the abort of `AbortSignal.timeout`, `failure` otherwise.
fn network(failure: NetworkFailure, err: &JsValue) -> AppError {
    if is_timeout(err) {
        network_error(NetworkFailure::Timeout, "")
    } else {
        network_error(failure, &js_detail(err))
    }
}

#[wasm_bindgen]
extern "C" {
    /// The global `fetch` of the page, worker or test runtime the module runs in.
    #[wasm_bindgen(js_name = fetch, catch)]
    fn global_fetch(input: &str, init: &RequestInit) -> Result<Promise, JsValue>;

    /// `AbortSignal.timeout(ms)`. Throws (caught) where it does not exist (older browsers).
    #[wasm_bindgen(js_namespace = AbortSignal, js_name = timeout, catch)]
    fn abort_signal_timeout(milliseconds: u32) -> Result<AbortSignal, JsValue>;

    /// The global `setTimeout` (page, worker or Node).
    #[wasm_bindgen(js_name = setTimeout, catch)]
    fn set_timeout(handler: &Function, milliseconds: i32) -> Result<JsValue, JsValue>;
}

/// `target[key]`, `undefined` if it cannot be read.
fn property(target: &JsValue, key: &str) -> JsValue {
    if target.is_undefined() || target.is_null() {
        return JsValue::UNDEFINED;
    }
    Reflect::get(target, &JsValue::from_str(key)).unwrap_or(JsValue::UNDEFINED)
}

/// `location.origin` of the page or worker. `None` only in Node (no `location`,
/// `process.versions.node` set). Anything else without an origin is refused.
fn page_origin() -> Result<Option<String>, String> {
    let global = js_sys::global();
    if let Some(origin) = property(&property(&global, "location"), "origin").as_string() {
        return Ok(Some(origin));
    }
    let node = property(&property(&property(&global, "process"), "versions"), "node");
    if node.as_string().is_some() {
        return Ok(None);
    }
    Err(api::error_json(&AppError::new(
        ErrorCode::Blocked,
        "Blocked: the page's origin could not be determined.",
    )))
}

fn page(origin: &Option<String>) -> PageOrigin<'_> {
    origin
        .as_deref()
        .map_or(PageOrigin::NotABrowser, PageOrigin::Page)
}

impl Backend for BrowserBackend {
    async fn token(&self) -> Result<Secret, AppError> {
        let failed = || {
            AppError::new(
                ErrorCode::Auth,
                "Could not get an access token from the host.",
            )
        };
        // Neither the callback's error nor its value is ever put in the message.
        let value = self.get_token.call0(&JsValue::NULL).map_err(|_| failed())?;
        let value = JsFuture::from(Promise::resolve(&value))
            .await
            .map_err(|_| failed())?;
        value.as_string().map(Secret::new).ok_or_else(failed)
    }

    async fn send(
        &self,
        request: &AllowedRequest,
        authorization: &Secret,
        body: Option<&[u8]>,
    ) -> Result<Reply, AppError> {
        let headers = Headers::new()
            .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not build the request."))?;
        for (name, value) in request_headers(authorization, body.is_some()) {
            // The error could hold the value: never pass it on.
            headers.set(name, value).map_err(|_| {
                AppError::new(
                    ErrorCode::Auth,
                    "The credentials contain characters that cannot be sent.",
                )
            })?;
        }
        let init = RequestInit::new();
        init.set_method(request.method());
        init.set_headers(&headers);
        let mode = match fetch_mode(
            page(&self.page),
            &request.url().origin().ascii_serialization(),
        ) {
            FetchMode::SameOrigin => RequestMode::SameOrigin,
            FetchMode::Cors => RequestMode::Cors,
        };
        init.set_mode(mode);
        init.set_redirect(RequestRedirect::Manual);
        init.set_credentials(RequestCredentials::Omit);
        init.set_cache(RequestCache::NoStore);
        init.set_referrer_policy(ReferrerPolicy::NoReferrer);
        // Without `AbortSignal.timeout` (older browsers) the request has no timeout of its own.
        if let Ok(signal) = abort_signal_timeout(REQUEST_TIMEOUT_MS) {
            init.set_signal(Some(&signal));
        }
        if let Some(body) = body {
            init.set_body(&Uint8Array::from(body).into());
        }
        let response = JsFuture::from(
            global_fetch(request.url().as_str(), &init)
                .map_err(|e| network_error(NetworkFailure::Send, &js_detail(&e)))?,
        )
        .await
        .map_err(|e| network(NetworkFailure::Connect, &e))?;
        let response: Response = response
            .dyn_into()
            .map_err(|_| AppError::new(ErrorCode::Unexpected, "Unexpected fetch result."))?;
        let status = response.status();
        let response_headers = response.headers();
        let rate = RateHeaders::from_lookup(|name| response_headers.get(name).ok().flatten());
        // Readable on a same-origin answer (and on a real 3xx in Node); hidden on the browser's
        // opaque redirect (status 0) and, unless exposed, on a cross-origin answer.
        let challenged = response_headers.has("WWW-Authenticate").unwrap_or(false);
        let read_failed = |e: JsValue| network(NetworkFailure::Broken, &e);
        let buffer = JsFuture::from(response.array_buffer().map_err(read_failed)?)
            .await
            .map_err(read_failed)?;
        Ok(Reply::new(status, Uint8Array::new(&buffer).to_vec())
            .with_rate(rate)
            .with_challenge(challenged))
    }

    /// `setTimeout` in a `Promise`. Should the timer be missing, the wait is skipped (the
    /// attempts stay bounded by `throttle::MAX_ATTEMPTS`).
    async fn sleep(&self, duration: Duration) {
        let ms = i32::try_from(duration.as_millis()).unwrap_or(i32::MAX);
        let promise = Promise::new(&mut |resolve, _reject| {
            if set_timeout(&resolve, ms).is_err() {
                let _ = resolve.call0(&JsValue::NULL);
            }
        });
        let _ = JsFuture::from(promise).await;
    }

    fn now_unix_ms(&self) -> u64 {
        js_sys::Date::now() as u64
    }
}

/// Unix seconds from the browser clock.
fn now() -> u64 {
    (js_sys::Date::now() / 1000.0) as u64
}

/// The built-in presets: JSON array of `Profile`.
#[wasm_bindgen]
pub fn list_presets() -> String {
    api::list_presets()
}

/// Checks a profile before it is saved (`Profile::validate`, the desktop's rule). Returns
/// nothing; throws `AppError` JSON.
#[wasm_bindgen]
pub fn validate_profile(profile_json: String) -> Result<(), JsValue> {
    api::validate_profile(&profile_json).map_err(JsValue::from)
}

/// Checks a history request (`domain::history::plan`) without fetching; throws `AppError` JSON.
#[wasm_bindgen]
pub fn check_history_request(request_json: String) -> Result<(), JsValue> {
    api::check_history_request(&request_json, now()).map_err(JsValue::from)
}

/// Detects the process of the active project of `settings_json` (a `Settings`). Resolves to
/// `Detection` JSON (profile and notes); rejects with `AppError` JSON.
#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn detect_profile(
    settings_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    let origin = page_origin()?;
    api::detect_profile(
        &settings_json,
        BrowserBackend {
            get_token,
            page: origin.clone(),
        },
        page(&origin),
        now,
    )
    .await
    .map(JsValue::from)
    .map_err(JsValue::from)
}

/// Fetches the work items of the active project of `settings_json` (a `Settings`; its overlay
/// applies) with `profile_json` (a `Profile`, e.g. `Detection.profile`).
/// Resolves to `Snapshot` JSON; rejects with `AppError` JSON.
#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn fetch_snapshot(
    settings_json: String,
    profile_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    let origin = page_origin()?;
    api::fetch_snapshot(
        &settings_json,
        &profile_json,
        BrowserBackend {
            get_token,
            page: origin.clone(),
        },
        page(&origin),
    )
    .await
    .map(JsValue::from)
    .map_err(JsValue::from)
}

/// Fills the new optional fields of `profile_json` (a `Profile`) from the field list of the active
/// project of `settings_json`: `fields_json` (a JSON array kept for the process), or `null` to
/// read it (one `GET`, only while a new field is unset). Resolves to `ProfileFill` JSON; rejects
/// with `AppError` JSON.
#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn fill_profile_fields(
    settings_json: String,
    profile_json: String,
    fields_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    let origin = page_origin()?;
    api::fill_profile_fields(
        &settings_json,
        &profile_json,
        &fields_json,
        BrowserBackend {
            get_token,
            page: origin.clone(),
        },
        page(&origin),
    )
    .await
    .map(JsValue::from)
    .map_err(JsValue::from)
}

/// History snapshots of the active project of `settings_json` (a `Settings`; its overlay
/// applies) with `profile_json` (a `Profile`), for `request_json` (a `HistoryRequest`).
/// Resolves to `HistoryResult` JSON; rejects with `AppError` JSON.
#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn fetch_history(
    settings_json: String,
    profile_json: String,
    request_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    let origin = page_origin()?;
    api::fetch_history(
        &settings_json,
        &profile_json,
        &request_json,
        BrowserBackend {
            get_token,
            page: origin.clone(),
        },
        page(&origin),
        now,
    )
    .await
    .map(JsValue::from)
    .map_err(JsValue::from)
}

/// The projects of the collection of `settings_json` (a `Settings`; no project needed).
/// Resolves to a JSON array of `ProjectInfo`; rejects with `AppError` JSON.
#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn list_projects(
    settings_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    let origin = page_origin()?;
    api::list_projects(
        &settings_json,
        BrowserBackend {
            get_token,
            page: origin.clone(),
        },
        page(&origin),
    )
    .await
    .map(JsValue::from)
    .map_err(JsValue::from)
}

/// The teams of project `project_id` (its id) of the collection of `settings_json`.
/// Resolves to a JSON array of `TeamInfo`; rejects with `AppError` JSON.
#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn list_teams(
    settings_json: String,
    project_id: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    let origin = page_origin()?;
    api::list_teams(
        &settings_json,
        &project_id,
        BrowserBackend {
            get_token,
            page: origin.clone(),
        },
        page(&origin),
    )
    .await
    .map(JsValue::from)
    .map_err(JsValue::from)
}
