//! Checked as a Reader on Server 25H2 (#95): `ASOF` filters on past values, `asOf` returns the
//! values of that instant. Relations at an instant are NOT verified yet.
use std::collections::HashSet;

use futures_util::stream::{self, StreamExt, TryStreamExt};

use crate::domain::error::AppError;
use crate::domain::history::{
    canonical_instant, instant_from_unix, is_past, plan, HistoryItem, HistoryRequest,
    HistoryResult, HistorySnapshot,
};
use crate::domain::profile::Profile;
use crate::domain::settings::{ProjectOverlay, Target};
use crate::domain::work_item::WorkItem;

use super::feed::{ticks, Feed, FeedRead, Shape};
use super::fetch::{
    build_wiql, check_query_len, falls_back, hidden_type, map_items, query_ids, read_team_areas,
    str_field, target_id, team_area_filter, PathTerm, Selection, TeamRead, TeamScope,
};
use super::shared_read::SharedReads;
use super::transport::Transport;
use super::wiql;
use super::wire::{BatchRequest, WorkItem as WireItem};

const HISTORY_CONCURRENCY: usize = 4;

/// Team settings have no history; cache the current area paths across concurrent pace-chart calls.
const TEAM_AREAS_TTL_SECS: u64 = 120;

/// Cache TTL for a feed read, including a refused or too-costly result.
const FEED_TTL_SECS: u64 = 120;

/// Below this, the per-day method sends about as few requests without reading the whole project history.
const FEED_MIN_INSTANTS: usize = 3;

const AS_OF_LEN: usize = " ASOF ''".len() + "YYYY-MM-DDTHH:MM:SSZ".len();

/// `instant` is validated by `canonical_instant` so it cannot inject WIQL; `ASOF` follows `WHERE` and `ORDER BY`.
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
    let (query, selection) = match build_wiql(profile, overlay, None)? {
        None => (None, None),
        Some(base) => {
            let iteration = match request.iteration.as_deref().map(str::trim) {
                Some(path) if !path.is_empty() => Some(PathTerm {
                    field: profile.fields.iteration.clone(),
                    under: true,
                    value: path.to_string(),
                }),
                _ => None,
            };
            let clause = match &iteration {
                Some(term) => format!(" AND {}", term.wiql()?),
                None => String::new(),
            };
            let base_len = base.chars().count() + clause.chars().count() + AS_OF_LEN;
            check_query_len(base_len)?;
            // The overlay's area path replaces the team's areas: no need to read them.
            let areas = match TeamScope::of(target) {
                Some(t) if overlay.area_path.trim().is_empty() => {
                    let key = team_key(target, profile);
                    let read = || read_team_areas(transport, &t, profile);
                    let read = TEAM_AREAS.get(key, now, true, |_, _| true, read).await?;
                    read.and_then(|r| team_area_filter(&t, r, base_len, &mut warnings))
                }
                _ => None,
            };
            let query = match &areas {
                Some(a) => build_wiql(profile, overlay, Some(&a.clause))?.unwrap_or(base),
                None => base,
            };
            let selection = Selection::new(target, profile, overlay, areas, iteration)?;
            (Some(format!("{query}{clause}")), selection)
        }
    };
    if let (Some(query), Some(selection)) = (&query, &selection) {
        let instants = &planned.instants;
        let rebuilt = rebuild(
            transport, target, profile, overlay, query, selection, instants, now,
        );
        if let Some(snapshots) = rebuilt.await? {
            return Ok(HistoryResult {
                snapshots,
                future: planned.future,
                warnings,
            });
        }
    }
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

#[allow(clippy::too_many_arguments)]
async fn rebuild<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    query: &str,
    selection: &Selection,
    instants: &[String],
    now: u64,
) -> Result<Option<Vec<HistorySnapshot>>, AppError> {
    let ats: Option<Vec<i64>> = instants.iter().map(|i| ticks(i)).collect();
    let shape = Shape::new(profile, selection);
    let (Some(ats), Some(shape), Some(last)) = (ats, shape, instants.iter().max()) else {
        return Ok(None);
    };
    let key = format!("{}\n{}", project_key(target), shape.key());
    // A read started before `last` could miss a change saved between `at` and `last`.
    let usable = |at: u64, read: &FeedRead| match read {
        FeedRead::Ready(_) => instant_from_unix(at) >= *last,
        FeedRead::Refused => true,
        FeedRead::Costly { instants: tried } => instants.len() <= *tried,
    };
    let start = instants.len() >= FEED_MIN_INSTANTS;
    let read = || Feed::read(transport, &target.project, profile, shape, instants.len());
    let read = FEEDS.get(key, now, start, usable, read).await?;
    let Some(FeedRead::Ready(feed)) = read else {
        return Ok(None);
    };
    let mut nothing = true;
    let rebuilt = instants.iter().zip(ats).map(|(instant, at)| {
        let mut wire = feed.selected(selection, at);
        nothing &= wire.is_empty();
        let kept = kept_ids(target, profile, overlay, &wire);
        let outside = feed.items(&outside_predecessors(profile, &wire, &kept), at);
        add_visible(profile, overlay, &mut wire, outside);
        snapshot(target, profile, overlay, instant.clone(), now, &kept, &wire)
    });
    let snapshots: Vec<HistorySnapshot> = rebuilt.collect();
    // An empty selection may be a nonexistent path the server rejects; check once with WIQL.
    if nothing {
        let ids = query_ids(transport, Some(with_as_of(query, last)?)).await?;
        if !ids.is_empty() {
            return Ok(None);
        }
    }
    Ok(Some(snapshots))
}

fn project_key(target: &Target) -> String {
    let c = &target.connection;
    [
        &target.sign_in.to_string(),
        c.server_url.trim_end_matches('/'),
        &c.collection,
        &target.project,
    ]
    .join("\n")
}

/// Includes the profile's area field because it decides `UNDER` vs `=`.
fn team_key(target: &Target, profile: &Profile) -> String {
    let area = profile.fields.area_path.as_deref().unwrap_or_default();
    [&project_key(target), target.team.trim(), area].join("\n")
}

static TEAM_AREAS: SharedReads<TeamRead> = SharedReads::new(TEAM_AREAS_TTL_SECS, false);
static FEEDS: SharedReads<FeedRead> = SharedReads::new(FEED_TTL_SECS, true);

pub fn forget_shared_reads() {
    TEAM_AREAS.forget();
    FEEDS.forget();
}

async fn snapshot_at<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    query: Option<&str>,
    instant: String,
    now: u64,
) -> Result<(HistorySnapshot, Vec<String>), AppError> {
    let mut warnings = Vec::new();
    let Some(query) = query else {
        let empty = snapshot(target, profile, overlay, instant, now, &HashSet::new(), &[]);
        return Ok((empty, warnings));
    };
    let ids = query_ids(transport, Some(with_as_of(query, &instant)?)).await?;
    let mut wire = wiql::work_items(transport, &ids, |ids| batch_as_of(ids, &instant)).await?;
    let kept = kept_ids(target, profile, overlay, &wire);
    let wanted = outside_predecessors(profile, &wire, &kept);
    if !wanted.is_empty() {
        match wiql::work_items(transport, &wanted, |ids| batch_as_of(ids, &instant)).await {
            Ok(found) => add_visible(profile, overlay, &mut wire, found),
            Err(e) if falls_back(&e) => warnings.push(format!(
                "The dependencies outside the selection are unavailable ({}).",
                e.message
            )),
            Err(e) => return Err(e),
        }
    }
    let snapshot = snapshot(target, profile, overlay, instant, now, &kept, &wire);
    Ok((snapshot, warnings))
}

fn kept_ids(
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    wire: &[WireItem],
) -> HashSet<u32> {
    let (items, _, _) = map_items(target, profile, overlay, wire);
    items.iter().map(|i| i.id).collect()
}

fn add_visible(
    profile: &Profile,
    overlay: &ProjectOverlay,
    wire: &mut Vec<WireItem>,
    outside: Vec<WireItem>,
) {
    wire.extend(outside.into_iter().filter(|w| {
        let item_type = str_field(w, &profile.fields.item_type).unwrap_or_default();
        !hidden_type(profile, overlay, &item_type)
    }));
}

/// `wire` holds the selection and the predecessors outside it: the links between both sides
/// are kept.
fn snapshot(
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    instant: String,
    now: u64,
    kept: &HashSet<u32>,
    wire: &[WireItem],
) -> HistorySnapshot {
    let (all, dependencies, _) = map_items(target, profile, overlay, wire);
    let (inside, outside): (Vec<WorkItem>, Vec<WorkItem>) =
        all.into_iter().partition(|i| kept.contains(&i.id));
    HistorySnapshot {
        past: is_past(&instant, now),
        instant,
        items: inside.into_iter().map(history_item).collect(),
        predecessors: outside.into_iter().map(history_item).collect(),
        dependencies,
    }
}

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
    use std::task::Poll;

    use serde_json::{json, Value};

    use super::*;
    use crate::azure_devops::transport::{PostEndpoint, Scope};
    use crate::domain::error::ErrorCode;
    use crate::domain::profile::{DependencyLink, LinkMap};
    use crate::domain::settings::Connection;
    use crate::presets;

    struct Fake {
        ids: Vec<u32>,
        item: fn(u32) -> Option<Value>,
        refused: Option<(u32, AppError)>,
        posts: Mutex<Vec<(PostEndpoint, Value)>>,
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
        let _alone = alone();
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
        let posts = f.posts.lock().unwrap();
        assert_eq!(posts.len(), 6);
        let iteration = wiql::field(&profile().fields.iteration).unwrap();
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
        let _alone = alone();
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
        let query = posts[0].1["query"].as_str().unwrap();
        assert!(!query.contains("UNDER"), "{query}");
    }

    #[test]
    fn refused_predecessors_are_a_warning_other_errors_stop() {
        let _alone = alone();
        let mut f = fake(vec![1], |id| Some(story(id, vec![rel("Rel.Pred", 3)])));
        f.refused = Some((3, AppError::new(ErrorCode::Forbidden, "No access.")));
        let request = HistoryRequest {
            instants: vec!["2026-04-14T00:00:00Z".into(), "2026-04-15T00:00:00Z".into()],
            iteration: None,
        };
        let result = run(&f, &request, NOW).unwrap();
        assert_eq!(result.snapshots.len(), 2);
        assert!(result.snapshots.iter().all(|s| s.predecessors.is_empty()));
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
        let _alone = alone();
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
        rt.block_on(call(NOW + TEAM_AREAS_TTL_SECS)).unwrap();
        assert_eq!(f.gets.lock().unwrap().len(), 2);
    }

    #[test]
    fn a_shared_read_is_not_reused_after_the_sign_in_changed() {
        let _alone = alone();
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let f = fake(vec![1], |id| Some(story(id, vec![])));
        let request = HistoryRequest {
            instants: vec!["2026-04-14T00:00:00Z".into()],
            iteration: None,
        };
        for (sign_in, reads) in [(1, 1), (1, 1), (2, 2)] {
            let team = Target {
                team: "Areas Per Sign-in".into(),
                sign_in,
                ..target()
            };
            rt.block_on(fetch_history(
                &f,
                &team,
                &profile(),
                &ProjectOverlay::default(),
                &request,
                NOW,
            ))
            .unwrap();
            assert_eq!(f.gets.lock().unwrap().len(), reads);
        }
    }

    /// Take this in every test that calls `fetch_history`. The shared-read caches are static,
    /// so a later `now` drops another test's expired entries and breaks its read count.
    fn alone() -> std::sync::MutexGuard<'static, ()> {
        static ALONE: Mutex<()> = Mutex::new(());
        crate::lock_unpoisoned(&ALONE)
    }

    struct FeedFake {
        revisions: Vec<Value>,
        links: Vec<Value>,
        moved: Vec<Value>,
        current: Vec<u32>,
        refused: bool,
        project: &'static str,
        stuck: bool,
        page: usize,
        log: Mutex<Vec<String>>,
    }

    impl Transport for FeedFake {
        async fn get(
            &self,
            _: &Scope,
            resource: &str,
            query: &[(&str, &str)],
        ) -> Result<Vec<u8>, AppError> {
            self.log.lock().unwrap().push(resource.to_string());
            let rows = match resource {
                _ if self.refused => return Err(AppError::new(ErrorCode::Forbidden, "No.")),
                "wit/reporting/workitemrevisions" => &self.revisions,
                "wit/reporting/workitemlinks" => &self.links,
                "wit/workItems/3/revisions" | "wit/workItems/5/revisions" => {
                    let skip = query.iter().find(|(k, _)| *k == "$skip").unwrap().1;
                    let skip: usize = if self.stuck { 0 } else { skip.parse().unwrap() };
                    let id = if resource.contains("/3/") { 3 } else { 5 };
                    let own = self.moved.iter().filter(|r| r["id"] == id);
                    let page: Vec<&Value> = own.skip(skip).take(200).collect();
                    return Ok(json!({ "value": page }).to_string().into_bytes());
                }
                "wit/workItems/3/updates" | "wit/workItems/5/updates" => {
                    let update = json!({ "id": 1, "rev": 2, "fields": {
                        "System.AuthorizedDate": { "newValue": "2026-04-12T06:00:00Z" } } });
                    return Ok(json!({ "value": [update] }).to_string().into_bytes());
                }
                _ => return Err(AppError::new(ErrorCode::NotFound, "Not found.")),
            };
            let token = query.iter().find(|(k, _)| *k == "continuationToken");
            let from: usize = token.map_or(0, |(_, t)| t.parse().unwrap());
            let end = rows.len().min(from + self.page);
            let page = json!({ "values": rows[from..end], "isLastBatch": end == rows.len(),
                               "continuationToken": end.to_string() });
            Ok(page.to_string().into_bytes())
        }

        async fn post(&self, endpoint: PostEndpoint, body: &Value) -> Result<Vec<u8>, AppError> {
            let query = body["query"].as_str().unwrap_or_default();
            let kind = if query.contains(" ASOF ") || endpoint == PostEndpoint::WorkItemsBatch {
                "per day"
            } else {
                "current"
            };
            self.log.lock().unwrap().push(kind.into());
            let ids = self.current.iter().map(|i| json!({ "id": i }));
            Ok(json!({ "workItems": ids.collect::<Vec<_>>(), "value": [] })
                .to_string()
                .into_bytes())
        }
    }

    fn feed_profile() -> Profile {
        let mut p = profile();
        p.links.parent = "Tree-Reverse".into();
        p
    }

    fn row(id: u32, rev: u32, saved: &str, state: &str, more: Value) -> Value {
        let mut v = story(id, vec![]);
        v["rev"] = json!(rev);
        let f = v["fields"].as_object_mut().unwrap();
        f.insert("System.AuthorizedDate".into(), json!(saved));
        f.insert(profile().fields.state, json!(state));
        f.insert(profile().fields.project, json!("Feed"));
        f.extend(more.as_object().unwrap().clone());
        v
    }

    /// As one item's revisions come: with the changed date only.
    fn unsaved(id: u32, rev: u32, changed: &str, more: Value) -> Value {
        let mut v = row(id, rev, changed, "New", more);
        let f = v["fields"].as_object_mut().unwrap();
        let date = f.remove("System.AuthorizedDate").unwrap();
        f.insert("System.ChangedDate".into(), date);
        v
    }

    fn link(kind: &str, ends: (u32, u32), date: &str, active: bool, to_project: &str) -> Value {
        json!({ "attributes": { "linkType": kind, "sourceId": ends.0, "targetId": ends.1,
            "isActive": active, "changedDate": date, "changedBy": { "displayName": "Someone" },
            "sourceProjectId": "p1", "targetProjectId": to_project } })
    }

    fn feed_fake() -> FeedFake {
        let area = profile().fields.area_path.unwrap();
        let project = profile().fields.project;
        let day = |d: u32, time: &str| format!("2026-04-{d:02}T{time}Z");
        FeedFake {
            // Not in date order, as the server may answer.
            revisions: vec![
                row(1, 2, &day(12, "00:00:00"), "Active", json!({})),
                row(1, 1, &day(10, "08:00:00.5"), "New", json!({})),
                row(1, 3, &day(13, "00:00:00.003"), "Closed", json!({})),
                row(2, 1, &day(10, "08:00:00"), "New", json!({})),
                row(
                    2,
                    2,
                    &day(13, "08:00:00"),
                    "New",
                    json!({ "System.IsDeleted": true }),
                ),
                row(3, 1, &day(10, "08:00:00"), "New", json!({})),
                row(
                    4,
                    1,
                    &day(10, "08:00:00"),
                    "New",
                    json!({ area: "$Removed" }),
                ),
                row(5, 1, &day(10, "08:00:00"), "New", json!({})),
                row(5, 3, &day(13, "06:00:00"), "New", json!({})),
            ],
            links: vec![
                link("Tree-Forward", (2, 1), &day(11, "00:00:00"), true, "p1"),
                link("Rel.Succ", (3, 1), &day(10, "09:00:00"), true, "p1"),
                link("Rel.Succ", (3, 1), &day(12, "06:00:00"), true, "p2"),
                link("Rel.Succ", (3, 1), &day(12, "06:00:00"), false, "p1"),
                link("Rel.Other", (4, 1), &day(10, "09:00:00"), true, "p1"),
            ],
            moved: vec![
                unsaved(3, 1, &day(10, "08:00:00"), json!({})),
                // Dated in the past: only its update tells when it was saved.
                unsaved(
                    3,
                    2,
                    &day(11, "06:00:00"),
                    json!({ project.clone(): "Elsewhere" }),
                ),
                unsaved(5, 1, &day(10, "08:00:00"), json!({})),
                unsaved(5, 2, &day(12, "06:00:00"), json!({ project: "Elsewhere" })),
                unsaved(5, 3, &day(13, "06:00:00"), json!({})),
            ],
            current: vec![1, 5],
            refused: false,
            project: "Feed",
            stuck: false,
            page: 3,
            log: Mutex::new(Vec::new()),
        }
    }

    fn feed_run(
        f: &FeedFake,
        server: &str,
        requests: &[HistoryRequest],
        now: u64,
    ) -> Vec<HistoryResult> {
        let mut target = target();
        target.project = f.project.into();
        target.connection.server_url = format!("https://{server}.example.com");
        let (p, overlay) = (feed_profile(), ProjectOverlay::default());
        let calls = requests
            .iter()
            .map(|r| fetch_history(f, &target, &p, &overlay, r, now));
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(futures_util::future::try_join_all(calls))
            .unwrap()
    }

    fn april(days: std::ops::RangeInclusive<u32>) -> HistoryRequest {
        HistoryRequest {
            instants: days.map(|d| format!("2026-04-{d:02}T00:00:00Z")).collect(),
            iteration: None,
        }
    }

    #[test]
    fn days_are_rebuilt_from_the_feeds() {
        let _alone = alone();
        let f = feed_fake();
        let result = feed_run(&f, "rebuild", &[april(10..=14)], NOW).remove(0);
        type Day = (Vec<(u32, &'static str, Option<u32>)>, Vec<u32>, usize);
        let got: Vec<Day> = vec![
            (vec![], vec![], 0),
            (
                vec![
                    (1, "New", Some(2)),
                    (2, "New", None),
                    (3, "New", None),
                    (5, "New", None),
                ],
                vec![],
                1,
            ),
            // Saved at the instant itself: included.
            (
                vec![
                    (1, "Active", Some(2)),
                    (2, "New", None),
                    (3, "New", None),
                    (5, "New", None),
                ],
                vec![],
                1,
            ),
            // Saved 3 ms after the instant: not yet. 3 and 5 moved to another project the day before.
            (vec![(1, "Active", Some(2)), (2, "New", None)], vec![3], 1),
            // 5 came back.
            (vec![(1, "Closed", Some(2)), (5, "New", None)], vec![3], 1),
        ];
        for (snap, (items, outside, deps)) in result.snapshots.iter().zip(got) {
            let found: Vec<_> = snap
                .items
                .iter()
                .map(|i| (i.id, i.state.as_str(), i.parent))
                .collect();
            assert_eq!(found, items, "{}", snap.instant);
            let ids: Vec<u32> = snap.predecessors.iter().map(|i| i.id).collect();
            assert_eq!(
                (ids, snap.dependencies.len()),
                (outside, deps),
                "{}",
                snap.instant
            );
        }
        let revisions = "wit/reporting/workitemrevisions";
        let links = "wit/reporting/workitemlinks";
        let log = f.log.lock().unwrap();
        assert_eq!(
            log[..6],
            ["current", revisions, revisions, revisions, links, links]
        );
        let mut lookups = log[6..].to_vec();
        lookups.sort();
        let of = |id: u32, what: &str| format!("wit/workItems/{id}/{what}");
        assert_eq!(
            lookups,
            [
                of(3, "revisions"),
                of(3, "updates"),
                of(5, "revisions"),
                of(5, "updates")
            ]
        );
    }

    #[test]
    fn calls_share_one_read_until_a_later_instant_is_asked() {
        let _alone = alone();
        let f = feed_fake();
        let now = |secs: u64| HistoryRequest {
            instants: vec![instant_from_unix(NOW + secs)],
            iteration: None,
        };
        let reads = || {
            let log = f.log.lock().unwrap();
            let count = |s: &str| log.iter().filter(|l| *l == s).count();
            (count("current"), count("per day"))
        };
        feed_run(&f, "share", &[april(10..=14), april(8..=12), now(0)], NOW);
        assert_eq!(reads(), (1, 0));
        feed_run(&f, "share", &[april(9..=11)], NOW + 5);
        assert_eq!(reads(), (1, 0));
        // One new instant is not worth a read of the feeds.
        feed_run(&f, "share", &[now(5)], NOW + 5);
        assert_eq!(reads(), (1, 2));
        let mut refresh = april(10..=14);
        refresh.instants.push(instant_from_unix(NOW + 5));
        feed_run(&f, "share", &[refresh], NOW + 5);
        assert_eq!(reads(), (2, 2));
    }

    #[test]
    fn a_refused_costly_or_incomplete_feed_leaves_the_per_day_method() {
        let _alone = alone();
        let refused = FeedFake {
            refused: true,
            ..feed_fake()
        };
        let costly = FeedFake {
            page: 1,
            ..feed_fake()
        };
        let incomplete = FeedFake {
            current: vec![1, 5, 9],
            ..feed_fake()
        };
        let by_id = FeedFake {
            project: "00000000-0000-4000-8000-000000000001",
            ..feed_fake()
        };
        let date = "2026-04-10T08:00:00Z";
        let stuck = FeedFake {
            moved: (1..=200).map(|n| unsaved(3, n, date, json!({}))).collect(),
            stuck: true,
            ..feed_fake()
        };
        for (server, f, gets) in [
            ("refused", refused, 1),
            ("costly", costly, 10),
            ("incomplete", incomplete, 5),
            ("by-id", by_id, 5),
        ] {
            feed_run(&f, server, &[april(10..=14), april(9..=13)], NOW);
            let log = f.log.lock().unwrap();
            let count = |s: &str| log.iter().filter(|l| l.starts_with(s)).count();
            assert_eq!((count("wit/"), count("per day")), (gets, 20), "{server}");
        }
        // The lookups run side by side, so only the answer is fixed: the per-day method.
        let run = feed_run(&stuck, "stuck", &[april(10..=14)], NOW);
        assert_eq!(run[0].snapshots.len(), 5);
        let log = stuck.log.lock().unwrap();
        assert!(log.iter().filter(|l| *l == "per day").count() >= 10);
        assert!(log.len() < 30);
    }

    #[test]
    fn a_feed_too_costly_for_a_few_days_is_read_for_more() {
        let _alone = alone();
        let f = FeedFake {
            page: 1,
            ..feed_fake()
        };
        let reads = |request: HistoryRequest| {
            let before = f.log.lock().unwrap().len();
            feed_run(&f, "larger", &[request], NOW);
            let log = f.log.lock().unwrap();
            let count = |s: &str| log[before..].iter().filter(|l| *l == s).count();
            (count("current"), count("per day"))
        };
        assert_eq!(reads(april(10..=14)), (1, 10));
        assert_eq!(reads(april(11..=14)), (0, 8));
        assert_eq!(reads(april(1..=14)), (1, 0));
        assert_eq!(reads(april(10..=14)), (0, 0));
    }
}
