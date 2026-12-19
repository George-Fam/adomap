//! History: what the profile's query matched at past instants (`domain::history`), for the pace
//! charts. Per instant: the WIQL query of `fetch` (profile, team, overlay), restricted to
//! `HistoryRequest::iteration` when set, with `ASOF '<instant>'`; then `workitemsbatch` by 200
//! with `asOf` and relations; then the predecessors outside the result, by id, with `asOf`.
//!
//! Only `POST` to `wit/wiql` and `wit/workitemsbatch`, both already in the read-only allowlist
//! (`request::check_allowed`, unchanged): `ASOF` is query text and `asOf` a body field.
//! Checked as a Reader on Server 25H2 (#95): `ASOF` filters on past values, `asOf` returns the
//! values of that instant. Relations at an instant are NOT verified yet.
//!
//! Caching is the hosts' job (`domain::history::HistoryCache`): this module fetches what it is
//! asked for.
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::history::{canonical_instant, HistoryRequest, HistoryResult};
use crate::domain::profile::Profile;
use crate::domain::settings::{ProjectOverlay, Target};

use super::transport::Transport;
use super::wire::BatchRequest;

/// `query` with ` ASOF '<instant>'` appended. `instant` is checked (`canonical_instant`), so
/// the literal cannot carry query text. `ASOF` follows `WHERE` and `ORDER BY`.
pub fn with_as_of(query: &str, instant: &str) -> Result<String, AppError> {
    let instant = canonical_instant(instant)?;
    Ok(format!("{query} ASOF '{instant}'"))
}

/// The `workitemsbatch` body of one chunk at `instant` (canonical): relations, every field,
/// deleted or forbidden ids omitted, as `fetch` asks, plus `asOf`.
pub fn batch_as_of(ids: Vec<u32>, instant: &str) -> BatchRequest {
    BatchRequest {
        ids,
        expand: Some("Relations".into()),
        fields: None,
        error_policy: "Omit".into(),
        as_of: Some(instant.to_string()),
    }
}

/// The history `request` asks for: `domain::history::plan` (checked, canonical, future
/// instants set apart), then for each remaining instant the items `fetch::fetch_all` would
/// select at that instant (same WIQL, team areas and overlay; hidden states left out),
/// restricted to `request.iteration` (`[<profile iteration field>] UNDER '<path>'`), their
/// predecessors outside the result, and the dependency links between them, each mapped with
/// the profile's field and link names only. `now`: Unix seconds, for `plan` and
/// `HistorySnapshot::past`.
///
/// Errors as `fetch_all`'s (query too large, team settings fallbacks as warnings, network, TLS
/// and allowlist errors returned).
///
/// WORKER (history): fill in. Make `fetch`'s query building (`build_wiql`, `team_areas`,
/// `TeamScope`) and mapping helpers `pub(crate)` and reuse them; batch with
/// `wiql::work_items` and `batch_as_of`. Measure the cost on the VM and set
/// `domain::history::MAX_INSTANTS` from it.
pub async fn fetch_history<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    request: &HistoryRequest,
    now: u64,
) -> Result<HistoryResult, AppError> {
    let _ = (transport, target, profile, overlay, request, now);
    Err(AppError::new(
        ErrorCode::NotImplemented,
        "History is not available yet.",
    ))
}
