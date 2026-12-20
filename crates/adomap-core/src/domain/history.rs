//! History snapshots for the pace charts (#95, #96): the items the profile's query matched at
//! past instants, with the values they had then. Read through WIQL `ASOF` and `workitemsbatch`
//! `asOf` (`azure_devops::history`), both inside the read-only allowlist. No Analytics.
//!
//! The caller chooses the instants (each day of a sprint, each sprint boundary...). Past
//! instants never change, so the hosts cache them (`HistoryCache`) and fetch only the instants
//! they do not hold. Nothing here names a type, state, field or link: the profile does.
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::error::{AppError, ErrorCode};
use super::work_item::{Dependency, StateCategory};

/// Most instants one request may ask for. Provisional: set from the cost measured on the VM
/// (a 10-day sprint, a large backlog; #96).
pub const MAX_INSTANTS: usize = 60;

/// An instant is "past", and cached, when it is at least this long before the request: the
/// server's clock may be ahead of the host's, and a revision may land just before "now".
pub const PAST_MARGIN_SECS: u64 = 3600;

/// What the page asks for.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct HistoryRequest {
    /// UTC instants, ISO 8601: `YYYY-MM-DDTHH:MM:SSZ`, optionally with fractional seconds
    /// (`Date.prototype.toISOString`), which are dropped. Any order; duplicates are answered
    /// once. At most `MAX_INSTANTS`.
    pub instants: Vec<String>,
    /// Only items whose iteration path (the profile's `iteration` field) was this path or
    /// below it at each instant, e.g. one sprint. `None`: every item the query matched (the
    /// whole backlog, e.g. for the full burndown). Part of the cache key.
    #[serde(default)]
    pub iteration: Option<String>,
}

/// One item at one instant: what the charts read. Values are the item's at that instant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct HistoryItem {
    pub id: u32,
    pub title: String,
    pub item_type: String,
    pub state: String,
    /// From the profile (`Profile::category_of`); `Proposed` when it does not know the pair.
    pub state_category: StateCategory,
    /// The profile's `points` field; `None` without one or without a value.
    pub points: Option<f64>,
    /// Iteration path, same form as `WorkItem::iteration`.
    pub iteration: String,
    /// By the profile's parent link.
    pub parent: Option<u32>,
    /// The profile's `blocked_flag` field said Yes at the instant (as `WorkItem::blocked_flag`).
    /// `false` when the profile names no such field. Added in 0.7.
    #[serde(default)]
    pub blocked_flag: bool,
}

/// Everything the query matched at one instant.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
pub struct HistorySnapshot {
    /// Canonical form: `YYYY-MM-DDTHH:MM:SSZ`.
    pub instant: String,
    /// Whether the instant was past when fetched (`is_past`): its data never changes, and the
    /// hosts cache it. `false` for "now" (and the last `PAST_MARGIN_SECS`), fetched each time.
    pub past: bool,
    /// The items matching the profile's query, the project overlay and the team (as
    /// `fetch::fetch_teams` selects them), and `HistoryRequest::iteration`, at the instant.
    /// Hidden states are left out, as in a `Snapshot`.
    pub items: Vec<HistoryItem>,
    /// The predecessors (by the profile's dependency links) of `items` that are not in
    /// `items` (another sprint, outside the iteration filter), at the instant, so a chart can
    /// tell whether an item waited on an open dependency. Never counted in a chart's totals.
    pub predecessors: Vec<HistoryItem>,
    /// Dependency links at the instant between the items of `items` and `predecessors`.
    pub dependencies: Vec<Dependency>,
}

/// The answer to a `HistoryRequest`.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize, TS)]
pub struct HistoryResult {
    /// One per requested instant that is not in the future, in request order, without
    /// duplicates.
    pub snapshots: Vec<HistorySnapshot>,
    /// Requested instants later than "now" (canonical form): not fetched. The charts leave
    /// them blank ("days not reached yet").
    pub future: Vec<String>,
    /// Problems that did not stop the request (e.g. a team setting fallback), for display.
    pub warnings: Vec<String>,
}

/// The instants a request asks the server for, after `plan`.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HistoryPlan {
    /// Canonical, deduplicated, in request order, none in the future.
    pub instants: Vec<String>,
    /// Canonical, in request order: later than `now`.
    pub future: Vec<String>,
}

/// The format of `HistoryCache`. A stored cache of another format is read as empty, so its
/// instants are fetched again once. 2 (0.7): items carry `blocked_flag`; 0 is a cache written
/// before the format was stored.
pub const HISTORY_CACHE_FORMAT: u32 = 2;

/// The past snapshots of one project, kept with its `cache::Cache` (desktop: in
/// `cache/<project id>.json`; web extension: in memory for the page load, #57 may keep it
/// longer). Not exported to the page.
///
/// Invalidation: it lives and dies with the project's cache, which every host drops when the
/// profile, the overlay, the team or the connection changes (`AppService::save_profile`,
/// `save_settings`; `Cache::is_for`). A refresh rewrites the cache: it keeps this part when the
/// old cache `is_for` the same target. Only snapshots with `past == true` are stored. A cache
/// of another `format` (`HISTORY_CACHE_FORMAT`) is read as empty.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(from = "StoredHistoryCache")]
pub struct HistoryCache {
    /// Always `HISTORY_CACHE_FORMAT` once read or made.
    pub format: u32,
    pub entries: Vec<HistoryCacheEntry>,
}

impl Default for HistoryCache {
    fn default() -> Self {
        Self {
            format: HISTORY_CACHE_FORMAT,
            entries: Vec::new(),
        }
    }
}

/// A `HistoryCache` as stored, before the format check.
#[derive(Deserialize)]
struct StoredHistoryCache {
    #[serde(default)]
    format: u32,
    #[serde(default)]
    entries: Vec<HistoryCacheEntry>,
}

impl From<StoredHistoryCache> for HistoryCache {
    fn from(stored: StoredHistoryCache) -> Self {
        if stored.format == HISTORY_CACHE_FORMAT {
            Self {
                format: HISTORY_CACHE_FORMAT,
                entries: stored.entries,
            }
        } else {
            Self::default()
        }
    }
}

/// One cached snapshot and the iteration filter it was fetched with (the cache key is
/// `(iteration, snapshot.instant)`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct HistoryCacheEntry {
    #[serde(default)]
    pub iteration: Option<String>,
    pub snapshot: HistorySnapshot,
}

impl HistoryCache {
    /// The snapshot of `instant` (canonical) fetched with `iteration`, if kept.
    pub fn get(&self, iteration: Option<&str>, instant: &str) -> Option<&HistorySnapshot> {
        self.entries
            .iter()
            .find(|e| e.iteration.as_deref() == iteration && e.snapshot.instant == instant)
            .map(|e| &e.snapshot)
    }

    /// Keeps `snapshot` under `(iteration, snapshot.instant)`, replacing the same key. A
    /// snapshot that is not `past` is ignored.
    pub fn insert(&mut self, iteration: Option<String>, snapshot: HistorySnapshot) {
        if !snapshot.past {
            return;
        }
        self.entries
            .retain(|e| !(e.iteration == iteration && e.snapshot.instant == snapshot.instant));
        self.entries.push(HistoryCacheEntry {
            iteration,
            snapshot,
        });
    }
}

fn bad_instant() -> AppError {
    AppError::new(
        ErrorCode::InvalidInput,
        "A history instant is not a UTC date and time (YYYY-MM-DDTHH:MM:SSZ).",
    )
}

/// `instant` in canonical form, `YYYY-MM-DDTHH:MM:SSZ`: the shape is checked digit by digit
/// (so the text is safe in a WIQL literal and as a cache key) and fractional seconds are
/// dropped. The calendar is not checked (the server refuses a 30 February). The error does not
/// echo the input.
pub fn canonical_instant(instant: &str) -> Result<String, AppError> {
    let b = instant.as_bytes();
    let head = b.get(..19).ok_or_else(bad_instant)?;
    let shape_ok = head.iter().enumerate().all(|(i, c)| match i {
        4 | 7 => *c == b'-',
        10 => *c == b'T',
        13 | 16 => *c == b':',
        _ => c.is_ascii_digit(),
    });
    let tail = &b[19..];
    let tail_ok = match tail {
        [b'Z'] => true,
        [b'.', digits @ .., b'Z'] => !digits.is_empty() && digits.iter().all(u8::is_ascii_digit),
        _ => false,
    };
    if !shape_ok || !tail_ok {
        return Err(bad_instant());
    }
    Ok(format!("{}Z", &instant[..19]))
}

/// Unix seconds as a canonical instant (`YYYY-MM-DDTHH:MM:SSZ`, UTC).
pub fn instant_from_unix(secs: u64) -> String {
    let days = secs / 86_400;
    let rem = secs % 86_400;
    // Civil date from days since 1970-01-01 (H. Hinnant's `civil_from_days`).
    let z = days as i64 + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    format!(
        "{year:04}-{month:02}-{day:02}T{:02}:{:02}:{:02}Z",
        rem / 3600,
        rem % 3600 / 60,
        rem % 60
    )
}

/// Whether `instant` (canonical) is at least `PAST_MARGIN_SECS` before `now` (Unix seconds).
/// Canonical instants of years 1000 to 9999 compare as text.
pub fn is_past(instant: &str, now: u64) -> bool {
    instant <= instant_from_unix(now.saturating_sub(PAST_MARGIN_SECS)).as_str()
}

/// Checks and splits a request: at most `MAX_INSTANTS`, each instant canonical
/// (`canonical_instant`), duplicates dropped, instants later than `now` (Unix seconds) set
/// apart. The error is `invalid_input`.
pub fn plan(request: &HistoryRequest, now: u64) -> Result<HistoryPlan, AppError> {
    if request.instants.len() > MAX_INSTANTS {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            format!("Too many history instants (at most {MAX_INSTANTS})."),
        ));
    }
    let now = instant_from_unix(now);
    let mut out = HistoryPlan::default();
    for raw in &request.instants {
        let instant = canonical_instant(raw)?;
        if out.instants.contains(&instant) || out.future.contains(&instant) {
            continue;
        }
        if instant > now {
            out.future.push(instant);
        } else {
            out.instants.push(instant);
        }
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_history_cache_of_another_format_reads_as_empty() {
        let snapshot = HistorySnapshot {
            instant: "2026-04-14T00:00:00Z".into(),
            past: true,
            items: vec![HistoryItem {
                id: 1,
                title: "One".into(),
                item_type: "Story".into(),
                state: "Doing".into(),
                state_category: StateCategory::InProgress,
                points: Some(3.0),
                iteration: r"P\S1".into(),
                parent: None,
                blocked_flag: true,
            }],
            predecessors: Vec::new(),
            dependencies: Vec::new(),
        };
        let mut cache = HistoryCache::default();
        cache.insert(None, snapshot.clone());
        let text = serde_json::to_value(&cache).unwrap();
        assert_eq!(text["format"], HISTORY_CACHE_FORMAT);
        let back: HistoryCache = serde_json::from_value(text.clone()).unwrap();
        assert_eq!(back.get(None, &snapshot.instant), Some(&snapshot));

        // Written before 0.7: no format, items without the flag. Fetched again.
        let mut old = text;
        old.as_object_mut().unwrap().remove("format");
        old["entries"][0]["snapshot"]["items"][0]
            .as_object_mut()
            .unwrap()
            .remove("blocked_flag");
        let old: HistoryCache = serde_json::from_value(old).unwrap();
        assert_eq!(old, HistoryCache::default());
        assert_eq!(old.get(None, &snapshot.instant), None);
    }
}
