//! Tokens are requested fresh from the host per request and are never stored, logged, or included in errors.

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

// Same bound as the desktop transport's whole-request timeout.
const REQUEST_TIMEOUT_MS: u32 = 60_000;

#[derive(Clone)]
struct Page {
    origin: String,
    opaque: bool,
}

struct BrowserBackend {
    get_token: Function,
    page: Option<Page>,
}

fn js_detail(err: &JsValue) -> String {
    err.dyn_ref::<js_sys::Error>()
        .map(|e| String::from(e.message()))
        .unwrap_or_default()
}

fn is_timeout(err: &JsValue) -> bool {
    err.dyn_ref::<js_sys::Error>()
        .is_some_and(|e| e.name() == "TimeoutError" || e.name() == "AbortError")
}

fn network(failure: NetworkFailure, err: &JsValue) -> AppError {
    if is_timeout(err) {
        network_error(NetworkFailure::Timeout, "")
    } else {
        network_error(failure, &js_detail(err))
    }
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = fetch, catch)]
    fn global_fetch(input: &str, init: &RequestInit) -> Result<Promise, JsValue>;

    #[wasm_bindgen(js_namespace = AbortSignal, js_name = timeout, catch)]
    fn abort_signal_timeout(milliseconds: u32) -> Result<AbortSignal, JsValue>;

    #[wasm_bindgen(js_name = setTimeout, catch)]
    fn set_timeout(handler: &Function, milliseconds: i32) -> Result<JsValue, JsValue>;
}

fn property(target: &JsValue, key: &str) -> JsValue {
    if target.is_undefined() || target.is_null() {
        return JsValue::UNDEFINED;
    }
    Reflect::get(target, &JsValue::from_str(key)).unwrap_or(JsValue::UNDEFINED)
}

// Fail closed if `location.origin` is missing, except in Node (for tests).
// Azure DevOps Server 25H2 hosts dashboard widgets and their configuration in iframes
// sandboxed without `allow-same-origin`, so `self.origin` is `"null"` while `location.origin`
// still holds the page URL's origin for the collection check. The parent cannot forge it;
// `srcdoc` and `data:` pages yield `"null"`, which is refused; a `blob:` page reports its
// creator's origin, so only one made by an opaque origin yields `"null"`.
fn page_origin() -> Result<Option<Page>, String> {
    let global = js_sys::global();
    if let Some(origin) = property(&property(&global, "location"), "origin").as_string() {
        let opaque = property(&global, "origin").as_string().as_deref() == Some("null");
        return Ok(Some(Page { origin, opaque }));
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

fn page(page: &Option<Page>) -> PageOrigin<'_> {
    match page {
        Some(Page {
            origin,
            opaque: true,
        }) => PageOrigin::Sandboxed(origin),
        Some(Page { origin, .. }) => PageOrigin::Page(origin),
        None => PageOrigin::NotABrowser,
    }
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

    // If `setTimeout` is missing, skip the wait; attempts stay bounded by `throttle::MAX_ATTEMPTS`.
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

fn now() -> u64 {
    (js_sys::Date::now() / 1000.0) as u64
}

#[wasm_bindgen]
pub fn list_presets() -> String {
    api::list_presets()
}

#[wasm_bindgen]
pub fn validate_profile(profile_json: String) -> Result<(), JsValue> {
    api::validate_profile(&profile_json).map_err(JsValue::from)
}

#[wasm_bindgen]
pub fn read_stored_profile(profile_json: String) -> String {
    api::read_stored_profile(&profile_json)
}

#[wasm_bindgen]
pub fn check_history_request(request_json: String) -> Result<(), JsValue> {
    api::check_history_request(&request_json, now()).map_err(JsValue::from)
}

async fn run_api<F>(get_token: Function, call: F) -> Result<JsValue, JsValue>
where
    F: AsyncFnOnce(BrowserBackend, PageOrigin<'_>) -> Result<String, String>,
{
    let origin = page_origin()?;
    let backend = BrowserBackend {
        get_token,
        page: origin.clone(),
    };
    call(backend, page(&origin))
        .await
        .map(JsValue::from)
        .map_err(JsValue::from)
}

#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn detect_profile(
    settings_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    run_api(get_token, async |backend, page| {
        api::detect_profile(&settings_json, backend, page, now).await
    })
    .await
}

#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn check_process(
    settings_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    run_api(get_token, async |backend, page| {
        api::check_process(&settings_json, backend, page, now).await
    })
    .await
}

#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn fetch_snapshot(
    settings_json: String,
    profile_json: String,
    parts: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    run_api(get_token, async |backend, page| {
        api::fetch_snapshot(&settings_json, &profile_json, &parts, backend, page, now).await
    })
    .await
}

#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn fill_profile_fields(
    settings_json: String,
    profile_json: String,
    fields_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    run_api(get_token, async |backend, page| {
        api::fill_profile_fields(&settings_json, &profile_json, &fields_json, backend, page).await
    })
    .await
}

#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn fetch_history(
    settings_json: String,
    profile_json: String,
    request_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    run_api(get_token, async |backend, page| {
        api::fetch_history(
            &settings_json,
            &profile_json,
            &request_json,
            backend,
            page,
            now,
        )
        .await
    })
    .await
}

#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn list_projects(
    settings_json: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    run_api(get_token, async |backend, page| {
        api::list_projects(&settings_json, backend, page).await
    })
    .await
}

#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn project_info(
    settings_json: String,
    project_id: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    run_api(get_token, async |backend, page| {
        api::project_info(&settings_json, &project_id, backend, page).await
    })
    .await
}

#[wasm_bindgen(unchecked_return_type = "string")]
pub async fn list_teams(
    settings_json: String,
    project_id: String,
    #[wasm_bindgen(unchecked_param_type = "() => Promise<string>")] get_token: Function,
) -> Result<JsValue, JsValue> {
    run_api(get_token, async |backend, page| {
        api::list_teams(&settings_json, &project_id, backend, page).await
    })
    .await
}
