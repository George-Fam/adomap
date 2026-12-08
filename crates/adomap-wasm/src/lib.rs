//! adomap-wasm: `adomap-core` for the web extension (#26). Skeleton.
//!
//! To come: a `Transport` over the browser `fetch` API that applies the request rules of
//! `adomap_core::azure_devops::request` (read-only allowlist first), and the `wasm-bindgen`
//! entry points the extension page calls.

// Dependencies the transport and the entry points will use; referenced until then so the
// skeleton builds without unused-dependency warnings. Remove each line once the crate uses it.
use adomap_core as _;
use js_sys as _;
use serde as _;
use serde_json as _;
use url as _;
use wasm_bindgen as _;
use wasm_bindgen_futures as _;
use web_sys as _;
