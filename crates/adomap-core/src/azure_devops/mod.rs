//! Azure DevOps Server logic shared by every transport.
//!
//! - `transport`: the trait `fetch` and `discovery` use. The hosts implement it: `adomap-app`
//!   (`infra/azure_devops/http.rs`, reqwest) and `adomap-wasm` (browser `fetch`).
//! - `request`: the rules every transport applies: URLs, the read-only allowlist, the
//!   `api-version` probe, status mapping and redaction.
//! - `throttle`: `Retry-After` waits, backoff and pacing, applied by `request::execute`.
//! - `wire`: REST bodies. `fetch`: WIQL (IDs only) then `workitemsbatch` in chunks of 200.
//! - `wiql`: the WIQL query, the `workitemsbatch` loop and response decoding, for both.
//! - `discovery`: process discovery into a `Profile`.
//! - `history`: the items matched at past instants (WIQL `ASOF`, `workitemsbatch` `asOf`).
//! - `extension_data`: read-only access to the web extension's shared profiles (extension data).
pub mod discovery;
pub mod extension_data;
pub mod fetch;
pub mod history;
pub mod request;
pub mod throttle;
pub mod transport;
pub mod wiql;
pub mod wire;
