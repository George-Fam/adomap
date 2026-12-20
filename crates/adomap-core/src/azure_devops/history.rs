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
//! Caching snapshots is the hosts' job (`domain::history::HistoryCache`): this module fetches
//! what it is asked for. Only the team's area paths are kept, for `TEAM_AREAS_TTL_SECS`: the
//! pace charts send several history calls at once, and each would read them otherwise.
use std::collections::HashSet;
use std::future::Future;
use std::sync::Mutex;
use std::task::{Poll, Waker};

use futures_util::stream::{self, StreamExt, TryStreamExt};

use crate::domain::error::AppError;
use crate::domain::history::{
    canonical_instant, is_past, plan, HistoryItem, HistoryRequest, HistoryResult, HistorySnapshot,
};
use crate::domain::profile::Profile;
use crate::domain::settings::{ProjectOverlay, Target};
use crate::domain::work_item::WorkItem;

use super::fetch::{
    build_wiql, check_query_len, falls_back, hidden_type, map_items, query_ids, read_team_areas,
    str_field, target_id, team_area_filter, TeamRead, TeamScope,
};
use super::transport::Transport;
use super::wiql::{self, field as wiql_field, quote as wiql_quote};
use super::wire::{BatchRequest, WorkItem as WireItem};

/// Most instants fetched at once. Each instant is a WIQL query then its batches, in order.
const HISTORY_CONCURRENCY: usize = 4;

/// How long the team's area paths read by one history call serve the next ones (seconds).
/// Team settings have no history: every call reads them as they are now.
const TEAM_AREAS_TTL_SECS: u64 = 120;

/// Length of ` ASOF 'YYYY-MM-DDTHH:MM:SSZ'`, for the WIQL length limit.
const AS_OF_LEN: usize = " ASOF ''".len() + "YYYY-MM-DDTHH:MM:SSZ".len();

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
/// instants set apart), then for each remaining instant the items `fetch::fetch_teams` would
/// select at that instant (same WIQL, team areas and overlay; hidden states left out),
/// restricted to `request.iteration` (`[<profile iteration field>] UNDER '<path>'`), their
/// predecessors outside the result, and the dependency links between them, each mapped with
/// the profile's field and link names only. `now`: Unix seconds, for `plan` and
/// `HistorySnapshot::past`.
///
/// Per instant: one WIQL query, one `workitemsbatch` per 200 items, and one per 200
/// predecessors outside the result. Up to `HISTORY_CONCURRENCY` instants at once. The team's
/// area paths are read as they are now (team settings have no history), once for the calls
/// of the same team within `TEAM_AREAS_TTL_SECS` (`shared_team_areas`), and the parents
/// outside the team's areas that `fetch_teams` adds as context are not fetched.
///
/// Errors as `fetch_teams`'s (query too large, network, TLS and allowlist errors returned). A
/// team settings fallback, or predecessors the server refuses, are warnings.
pub async fn fetch_history<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    request: &HistoryRequest,
    now: u64,
) -> Result<HistoryResult, AppError> {
    let planned = plan(request, now)?;
    let mut warnings = Vec::new();
    let query = match build_wiql(profile, overlay, None)? {
        None => None,
        Some(base) => {
            let iteration = match request.iteration.as_deref().map(str::trim) {
                Some(path) if !path.is_empty() => format!(
                    " AND {} UNDER {}",
                    wiql_field(&profile.fields.iteration)?,
                    wiql_quote(path)
                ),
                _ => String::new(),
            };
            let base_len = base.chars().count() + iteration.chars().count() + AS_OF_LEN;
            check_query_len(base_len)?;
            // The overlay's area path replaces the team's areas: no need to read them.
            let areas = match TeamScope::of(target) {
                Some(t) if overlay.area_path.trim().is_empty() => {
                    let read = shared_team_areas(team_key(target, profile), now, || {
                        read_team_areas(transport, &t, profile)
                    })
                    .await?;
                    team_area_filter(&t, read, base_len, &mut warnings)
                }
                _ => None,
            };
            let query = match &areas {
                Some(clause) => build_wiql(profile, overlay, Some(clause))?.unwrap_or(base),
                None => base,
            };
            Some(format!("{query}{iteration}"))
        }
    };
    let fetched: Vec<(HistorySnapshot, Vec<String>)> = stream::iter(planned.instants)
        .map(|instant| {
            snapshot_at(
                transport,
                target,
                profile,
                overlay,
                query.as_deref(),
                instant,
                now,
            )
        })
        .buffered(HISTORY_CONCURRENCY)
        .try_collect()
        .await?;
    let mut snapshots = Vec::with_capacity(fetched.len());
    for (snapshot, more) in fetched {
        for w in more {
            if !warnings.contains(&w) {
                warnings.push(w);
            }
        }
        snapshots.push(snapshot);
    }
    Ok(HistoryResult {
        snapshots,
        future: planned.future,
        warnings,
    })
}

/// The key of a team's area paths in `shared_team_areas`: the collection, project, team and
/// the profile's area field (it decides `UNDER` or `=`).
fn team_key(target: &Target, profile: &Profile) -> String {
    let c = &target.connection;
    let area = profile.fields.area_path.as_deref().unwrap_or_default();
    [
        c.server_url.trim_end_matches('/'),
        &c.collection,
        &target.project,
        target.team.trim(),
        area,
    ]
    .join("\n")
}

enum TeamEntry {
    /// A call is reading them; the wakers of the calls waiting for it.
    Reading(Vec<Waker>),
    /// Read at `at` (Unix seconds).
    Read { at: u64, read: TeamRead },
}

static TEAM_AREAS: Mutex<Vec<(String, TeamEntry)>> = Mutex::new(Vec::new());

fn team_areas_lock() -> std::sync::MutexGuard<'static, Vec<(String, TeamEntry)>> {
    crate::lock_unpoisoned(&TEAM_AREAS)
}

/// Removes `key`'s reading entry and wakes its waiters, unless the read completed (`done`):
/// a call dropped or failed mid-read lets the next one read.
struct ReadingGuard {
    key: String,
    done: bool,
}

impl Drop for ReadingGuard {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        let mut entries = team_areas_lock();
        if let Some(n) = entries.iter().position(|(k, _)| *k == self.key) {
            if let (_, TeamEntry::Reading(wakers)) = entries.remove(n) {
                wakers.into_iter().for_each(Waker::wake);
            }
        }
    }
}

/// What `read` gives for `key`, read once for the calls within `TEAM_AREAS_TTL_SECS` of `now`
/// (Unix seconds): a call that finds it being read waits for that read. Errors (network, TLS,
/// allowlist) are not kept.
async fn shared_team_areas<F, Fut>(key: String, now: u64, read: F) -> Result<TeamRead, AppError>
where
    F: FnOnce() -> Fut,
    Fut: Future<Output = Result<TeamRead, AppError>>,
{
    loop {
        let reading = {
            let mut entries = team_areas_lock();
            entries.retain(|(_, e)| match e {
                TeamEntry::Read { at, .. } => now >= *at && now - at < TEAM_AREAS_TTL_SECS,
                TeamEntry::Reading(_) => true,
            });
            match entries.iter().find(|(k, _)| *k == key) {
                Some((_, TeamEntry::Read { read, .. })) => return Ok(read.clone()),
                Some((_, TeamEntry::Reading(_))) => true,
                None => {
                    entries.push((key.clone(), TeamEntry::Reading(Vec::new())));
                    false
                }
            }
        };
        if !reading {
            break;
        }
        // Until that read ends (its entry is no longer `Reading`).
        std::future::poll_fn(|cx| {
            let mut entries = team_areas_lock();
            match entries.iter_mut().find(|(k, _)| *k == key) {
                Some((_, TeamEntry::Reading(wakers))) => {
                    wakers.push(cx.waker().clone());
                    Poll::Pending
                }
                _ => Poll::Ready(()),
            }
        })
        .await;
    }
    let mut guard = ReadingGuard {
        key: key.clone(),
        done: false,
    };
    let found = read().await?;
    let mut entries = team_areas_lock();
    if let Some((_, entry)) = entries.iter_mut().find(|(k, _)| *k == key) {
        let previous = std::mem::replace(
            entry,
            TeamEntry::Read {
                at: now,
                read: found.clone(),
            },
        );
        if let TeamEntry::Reading(wakers) = previous {
            wakers.into_iter().for_each(Waker::wake);
        }
    }
    guard.done = true;
    Ok(found)
}

/// The snapshot at `instant` (canonical) of `query` (the WIQL text without `ASOF`; `None`:
/// the profile has no visible type), and its warnings.
async fn snapshot_at<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    query: Option<&str>,
    instant: String,
    now: u64,
) -> Result<(HistorySnapshot, Vec<String>), AppError> {
    let past = is_past(&instant, now);
    let mut warnings = Vec::new();
    let Some(query) = query else {
        let snapshot = HistorySnapshot {
            instant,
            past,
            items: Vec::new(),
            predecessors: Vec::new(),
            dependencies: Vec::new(),
        };
        return Ok((snapshot, warnings));
    };
    let ids = query_ids(transport, Some(with_as_of(query, &instant)?)).await?;
    let mut wire = wiql::work_items(transport, &ids, |ids| batch_as_of(ids, &instant)).await?;
    let (items, _, _) = map_items(target, profile, overlay, &wire);
    let kept: HashSet<u32> = items.iter().map(|i| i.id).collect();
    let wanted = outside_predecessors(profile, &wire, &kept);
    if !wanted.is_empty() {
        match wiql::work_items(transport, &wanted, |ids| batch_as_of(ids, &instant)).await {
            Ok(found) => wire.extend(found.into_iter().filter(|w| {
                let item_type = str_field(w, &profile.fields.item_type).unwrap_or_default();
                !hidden_type(profile, overlay, &item_type)
            })),
            Err(e) if falls_back(&e) => warnings.push(format!(
                "The dependencies outside the selection are unavailable ({}).",
                e.message
            )),
            Err(e) => return Err(e),
        }
    }
    // Mapped again with the predecessors: the links between both sides are kept.
    let (all, dependencies, _) = map_items(target, profile, overlay, &wire);
    let (inside, outside): (Vec<WorkItem>, Vec<WorkItem>) =
        all.into_iter().partition(|i| kept.contains(&i.id));
    let snapshot = HistorySnapshot {
        instant,
        past,
        items: inside.into_iter().map(history_item).collect(),
        predecessors: outside.into_iter().map(history_item).collect(),
        dependencies,
    };
    Ok((snapshot, warnings))
}

/// The ids of the predecessors (by the profile's dependency links, read on the successor's
/// reverse end) of the `kept` items that the query did not return, in first-seen order.
fn outside_predecessors(profile: &Profile, wire: &[WireItem], kept: &HashSet<u32>) -> Vec<u32> {
    let returned: HashSet<u32> = wire.iter().map(|w| w.id).collect();
    let mut seen = HashSet::new();
    wire.iter()
        .filter(|w| kept.contains(&w.id))
        .flat_map(|w| &w.relations)
        .filter(|r| {
            profile
                .links
                .dependencies
                .iter()
                .any(|l| l.reverse == r.rel)
        })
        .filter_map(|r| target_id(&r.url))
        .filter(|id| !returned.contains(id) && seen.insert(*id))
        .collect()
}

fn history_item(w: WorkItem) -> HistoryItem {
    HistoryItem {
        id: w.id,
        title: w.title,
        item_type: w.item_type,
        state: w.state,
        state_category: w.state_category,
        points: w.points,
        iteration: w.iteration,
        parent: w.parent,
        blocked_flag: w.blocked_flag,
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::{json, Value};

    use super::*;
    use crate::azure_devops::transport::{PostEndpoint, Scope};
    use crate::domain::error::ErrorCode;
    use crate::domain::profile::{DependencyLink, LinkMap};
    use crate::domain::settings::Connection;
    use crate::presets;

    /// WIQL answers `ids`; each batch answers `item(id)` for its ids (`None`: omitted). A batch
    /// holding the `refused` id fails with that error.
    struct Fake {
        ids: Vec<u32>,
        item: fn(u32) -> Option<Value>,
        refused: Option<(u32, AppError)>,
        posts: Mutex<Vec<(PostEndpoint, Value)>>,
        /// The team settings `GET`s (answered `404` after a pause).
        gets: Mutex<Vec<String>>,
    }

    impl Transport for Fake {
        async fn get(
            &self,
            scope: &Scope,
            resource: &str,
            _: &[(&str, &str)],
        ) -> Result<Vec<u8>, AppError> {
            self.gets
                .lock()
                .unwrap()
                .push(format!("{scope:?} {resource}"));
            // Lets a concurrent call find the read under way.
            let mut yielded = false;
            std::future::poll_fn(|cx| {
                if yielded {
                    Poll::Ready(())
                } else {
                    yielded = true;
                    cx.waker().wake_by_ref();
                    Poll::Pending
                }
            })
            .await;
            Err(AppError::new(ErrorCode::NotFound, "Not found."))
        }

        async fn post(&self, endpoint: PostEndpoint, body: &Value) -> Result<Vec<u8>, AppError> {
            self.posts.lock().unwrap().push((endpoint, body.clone()));
            let out = match endpoint {
                PostEndpoint::Wiql => {
                    let refs: Vec<Value> = self.ids.iter().map(|i| json!({ "id": i })).collect();
                    json!({ "workItems": refs })
                }
                PostEndpoint::WorkItemsBatch => {
                    let ids: Vec<u32> = serde_json::from_value(body["ids"].clone()).unwrap();
                    if let Some((_, e)) = self.refused.as_ref().filter(|(i, _)| ids.contains(i)) {
                        return Err(e.clone());
                    }
                    let v: Vec<Value> = ids.iter().filter_map(|i| (self.item)(*i)).collect();
                    json!({ "value": v })
                }
            };
            Ok(out.to_string().into_bytes())
        }
    }

    fn fake(ids: Vec<u32>, item: fn(u32) -> Option<Value>) -> Fake {
        Fake {
            ids,
            item,
            refused: None,
            posts: Mutex::new(Vec::new()),
            gets: Mutex::new(Vec::new()),
        }
    }

    fn profile() -> Profile {
        let mut p = presets::builtin().remove(0);
        p.links = LinkMap {
            parent: "Rel.Parent".into(),
            dependencies: vec![DependencyLink {
                forward: "Rel.Succ".into(),
                reverse: "Rel.Pred".into(),
            }],
        };
        p.hidden_types = vec!["Secret".into()];
        p
    }

    fn target() -> Target {
        let connection = Connection {
            server_url: "https://devops.example.com/tfs".into(),
            ..Connection::default()
        };
        Target::new(connection, "Atlas")
    }

    fn rel(rel: &str, id: u32) -> Value {
        json!({ "rel": rel, "url": format!("https://devops.example.com/_apis/wit/workItems/{id}") })
    }

    /// An item of the profile's lowest level in `Atlas\S1`, worth 3 points, with `relations`.
    fn story(id: u32, relations: Vec<Value>) -> Value {
        let p = profile();
        let f = &p.fields;
        let kind = p.levels.last().unwrap().types[0].clone();
        json!({ "id": id, "fields": {
            f.item_type.clone(): kind, f.state.clone(): "Active", f.title.clone(): format!("t{id}"),
            f.iteration.clone(): "Atlas\\S1", f.points.clone().unwrap(): 3 },
            "relations": relations })
    }

    fn run(f: &Fake, request: &HistoryRequest, now: u64) -> Result<HistoryResult, AppError> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(fetch_history(
            f,
            &target(),
            &profile(),
            &ProjectOverlay::default(),
            request,
            now,
        ))
    }

    /// 2026-04-20T00:00:00Z.
    const NOW: u64 = 1_776_643_200;

    #[test]
    fn each_instant_asks_as_of_it_by_200_with_the_iteration() {
        let ids: Vec<u32> = (1..=250).collect();
        let f = fake(ids, |id| Some(story(id, vec![])));
        let request = HistoryRequest {
            instants: vec![
                "2026-04-14T00:00:00.000Z".into(),
                "2026-04-19T23:30:00Z".into(),
                "2026-04-14T00:00:00Z".into(),
                "2026-04-21T00:00:00Z".into(),
            ],
            iteration: Some("Atlas\\O'S1".into()),
        };
        let result = run(&f, &request, NOW).unwrap();
        // Duplicates answered once, the future set apart; "past" with the margin.
        let got: Vec<(&str, bool, usize)> = result
            .snapshots
            .iter()
            .map(|s| (s.instant.as_str(), s.past, s.items.len()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("2026-04-14T00:00:00Z", true, 250),
                ("2026-04-19T23:30:00Z", false, 250)
            ]
        );
        assert_eq!(result.future, vec!["2026-04-21T00:00:00Z".to_string()]);
        let item = &result.snapshots[0].items[0];
        assert_eq!(
            (item.points, item.iteration.as_str()),
            (Some(3.0), "Atlas\\S1")
        );
        // Per instant: the query, then 200 and 50 ids, all at that instant.
        let posts = f.posts.lock().unwrap();
        assert_eq!(posts.len(), 6);
        let iteration = wiql_field(&profile().fields.iteration).unwrap();
        for instant in ["2026-04-14T00:00:00Z", "2026-04-19T23:30:00Z"] {
            let n = posts
                .iter()
                .position(|(_, b)| b["query"].as_str().is_some_and(|q| q.contains(instant)))
                .unwrap();
            let query = posts[n].1["query"].as_str().unwrap();
            let tail = format!(" AND {iteration} UNDER 'Atlas\\O''S1' ASOF '{instant}'");
            assert!(query.ends_with(&tail), "{query}");
            let batches: Vec<(usize, &Value)> = posts
                .iter()
                .filter(|(_, b)| b["asOf"] == instant)
                .map(|(_, b)| (b["ids"].as_array().unwrap().len(), &b["$expand"]))
                .collect();
            let relations = json!("Relations");
            assert_eq!(batches, vec![(200, &relations), (50, &relations)]);
        }
    }

    #[test]
    fn predecessors_outside_are_fetched_as_of_the_instant() {
        // 1 waits on 2 (inside), 3 (outside), 4 (outside, hidden type) and 9 (gone). 3's own
        // predecessor 5 is not followed.
        let f = fake(vec![1, 2], |id| match id {
            1 => Some(story(
                1,
                vec![
                    rel("Rel.Pred", 2),
                    rel("Rel.Pred", 3),
                    rel("Rel.Pred", 4),
                    rel("Rel.Pred", 9),
                ],
            )),
            2 => Some(story(2, vec![rel("Rel.Succ", 1)])),
            3 => Some(story(3, vec![rel("Rel.Succ", 1), rel("Rel.Pred", 5)])),
            4 => {
                let mut v = story(4, vec![rel("Rel.Succ", 1)]);
                v["fields"][profile().fields.item_type] = json!("Secret");
                Some(v)
            }
            _ => None,
        });
        let request = HistoryRequest {
            instants: vec!["2026-04-14T00:00:00Z".into()],
            iteration: None,
        };
        let snap = run(&f, &request, NOW).unwrap().snapshots.remove(0);
        let ids = |v: &[HistoryItem]| v.iter().map(|i| i.id).collect::<Vec<_>>();
        assert_eq!(
            (ids(&snap.items), ids(&snap.predecessors)),
            (vec![1, 2], vec![3])
        );
        let deps: Vec<(u32, u32)> = snap
            .dependencies
            .iter()
            .map(|d| (d.predecessor, d.successor))
            .collect();
        assert_eq!(deps, vec![(2, 1), (3, 1)]);
        let posts = f.posts.lock().unwrap();
        let last = &posts.last().unwrap().1;
        assert_eq!(
            (&last["ids"], &last["asOf"]),
            (&json!([3, 4, 9]), &json!("2026-04-14T00:00:00Z"))
        );
        // Without an iteration filter, the query has no iteration condition.
        let query = posts[0].1["query"].as_str().unwrap();
        assert!(!query.contains("UNDER"), "{query}");
    }

    #[test]
    fn refused_predecessors_are_a_warning_other_errors_stop() {
        let mut f = fake(vec![1], |id| Some(story(id, vec![rel("Rel.Pred", 3)])));
        f.refused = Some((3, AppError::new(ErrorCode::Forbidden, "No access.")));
        let request = HistoryRequest {
            instants: vec!["2026-04-14T00:00:00Z".into(), "2026-04-15T00:00:00Z".into()],
            iteration: None,
        };
        let result = run(&f, &request, NOW).unwrap();
        assert_eq!(result.snapshots.len(), 2);
        assert!(result.snapshots.iter().all(|s| s.predecessors.is_empty()));
        // Once, not once per instant.
        assert_eq!(
            result.warnings,
            vec![
                "The dependencies outside the selection are unavailable (No access.).".to_string()
            ]
        );
        f.refused = Some((3, AppError::new(ErrorCode::Network, "unreachable")));
        assert_eq!(run(&f, &request, NOW).unwrap_err().code, ErrorCode::Network);
    }

    #[test]
    fn team_areas_are_read_once_for_the_calls_within_the_ttl() {
        let f = fake(vec![1], |id| Some(story(id, vec![])));
        let mut team = target();
        team.team = "Areas Once".into();
        let request = HistoryRequest {
            instants: vec!["2026-04-14T00:00:00Z".into()],
            iteration: None,
        };
        let (p, overlay) = (profile(), ProjectOverlay::default());
        let call = |now: u64| fetch_history(&f, &team, &p, &overlay, &request, now);
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        // Three calls at once: one read; each answer carries its fallback warning.
        let (a, b, c) = rt.block_on(futures_util::future::join3(
            call(NOW),
            call(NOW),
            call(NOW + 5),
        ));
        let warning = "The area paths of team Areas Once are unavailable (Not found.); \
                       showing the whole project's work items.";
        for r in [a, b, c] {
            assert_eq!(r.unwrap().warnings, vec![warning.to_string()]);
        }
        assert_eq!(
            *f.gets.lock().unwrap(),
            ["Team(\"Areas Once\") work/teamsettings/teamfieldvalues"]
        );
        // Read again once the time is up.
        rt.block_on(call(NOW + TEAM_AREAS_TTL_SECS)).unwrap();
        assert_eq!(f.gets.lock().unwrap().len(), 2);
    }
}
