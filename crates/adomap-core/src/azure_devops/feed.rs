//! Rebuilds past instants locally from the two reporting feeds. Verified against `ASOF` on
//! Server 25H2 across every day of two projects.
use std::collections::{BTreeMap, HashMap, HashSet};
use std::sync::Arc;

use futures_util::stream::{self, StreamExt, TryStreamExt};
use serde::de::DeserializeOwned;
use serde_json::{Map, Value};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::history::canonical_instant;
use crate::domain::profile::{DependencyLink, Profile};

use super::fetch::{area_field, falls_back, query_ids, Selection};
use super::transport::{Scope, Transport};
use super::wiql::{self, decode, BATCH_SIZE};
use super::wire::{
    FeedPage, LinkEvent, List, Relation, Revision as WireRevision, Update, WorkItem,
};

const REVISIONS: &str = "wit/reporting/workitemrevisions";
const LINKS: &str = "wit/reporting/workitemlinks";
// Server bookkeeping fields present in every process, so not in the profile.
// `ASOF` follows `System.AuthorizedDate` (save time), not `System.ChangedDate` (which imports can backdate).
const AUTHORIZED_DATE: &str = "System.AuthorizedDate";
const CHANGED_DATE: &str = "System.ChangedDate";
const IS_DELETED: &str = "System.IsDeleted";
// Area path assigned to revisions of a deleted area; `ASOF` excludes these items.
const REMOVED_AREA: &str = "$Removed";
const MAX_ROWS: usize = 100_000;
const MAX_LOOKUPS: usize = 20;
const LOOKUP_CONCURRENCY: usize = 4;
const LOOKUP_PAGE: usize = 200;
const MAX_LOOKUP_PAGES: usize = 25;

// Must match the first entry of `needed` in `Shape::new`.
const PROJECT_COLUMN: usize = 0;

struct Revision {
    at: i64,
    rev: u32,
    gone: bool,
    values: Vec<Value>,
}

struct Link {
    pair: usize,
    from: u32,
    to: u32,
    events: Vec<(i64, bool)>,
}

impl Link {
    fn active(&self, at: i64) -> bool {
        let n = self.events.partition_point(|(d, _)| *d <= at);
        n > 0 && self.events[n - 1].1
    }
}

#[derive(Debug)]
pub(crate) struct Shape {
    columns: Vec<String>,
    area: Option<String>,
    pairs: Vec<DependencyLink>,
}

impl Shape {
    // Returns `None` if the parent link's forward name cannot be derived; the links feed only uses forward names.
    pub(crate) fn new(profile: &Profile, selection: &Selection) -> Option<Self> {
        let f = &profile.fields;
        let area = area_field(profile);
        let needed = [&f.project, &f.item_type, &f.title, &f.state, &f.iteration];
        let optional = [&f.points, &f.blocked_flag, &area];
        let mut columns: Vec<String> = Vec::new();
        let names = needed
            .into_iter()
            .chain(optional.into_iter().flatten())
            .map(String::as_str);
        for name in names.chain(selection.fields()) {
            if !columns.iter().any(|c| c == name) {
                columns.push(name.to_string());
            }
        }
        let mut pairs = profile.links.dependencies.clone();
        pairs.push(DependencyLink {
            forward: opposite(&profile.links.parent)?,
            reverse: profile.links.parent.clone(),
        });
        Some(Shape {
            columns,
            area,
            pairs,
        })
    }

    pub(crate) fn key(&self) -> String {
        format!("{self:?}")
    }

    fn revision(&self, at: i64, rev: u32, fields: &Map<String, Value>) -> Revision {
        let get = |name: &str| field(fields, name);
        let area = self.area.as_deref().and_then(get).and_then(Value::as_str);
        Revision {
            at,
            rev,
            gone: get(IS_DELETED) == Some(&Value::Bool(true)) || area == Some(REMOVED_AREA),
            values: self
                .columns
                .iter()
                .map(|c| get(c).cloned().unwrap_or(Value::Null))
                .collect(),
        }
    }
}

fn field<'a>(fields: &'a Map<String, Value>, name: &str) -> Option<&'a Value> {
    fields.get(name).or_else(|| {
        let mut all = fields.iter();
        all.find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v)
    })
}

fn date(value: Option<&Value>) -> Result<i64, AppError> {
    value
        .and_then(Value::as_str)
        .and_then(ticks)
        .ok_or_else(|| unusable("a revision has no readable date"))
}

fn opposite(link_type: &str) -> Option<String> {
    let (forward, reverse) = ("-Forward", "-Reverse");
    let swap = |from: &str, to: &str| Some(format!("{}{to}", link_type.strip_suffix(from)?));
    swap(reverse, forward).or_else(|| swap(forward, reverse))
}

fn unusable(why: &str) -> AppError {
    AppError::new(
        ErrorCode::Server,
        format!("Unexpected response from the history feed: {why}"),
    )
}

/// 100 ns ticks since Unix epoch (matching server precision); `None` for invalid UTC dates.
pub(crate) fn ticks(date: &str) -> Option<i64> {
    let head = canonical_instant(date).ok()?;
    let n = |r: std::ops::Range<usize>| head[r].parse::<i64>().ok();
    let (year, month, day) = (n(0..4)?, n(5..7)?, n(8..10)?);
    let days = crate::civil::days_from_civil(year, month as u32, day as u32);
    if crate::civil::civil_from_days(days) != (year, month, day) {
        return None;
    }
    let secs = days * 86_400 + n(11..13)? * 3_600 + n(14..16)? * 60 + n(17..19)?;
    let fraction = date[19..].trim_start_matches('.').trim_end_matches('Z');
    let fraction: i64 = format!("{fraction:0<7}")[..7].parse().ok()?;
    Some(secs * 10_000_000 + fraction)
}

#[derive(Clone)]
pub(crate) enum FeedRead {
    Ready(Arc<Feed>),
    Refused,
    // Too many pages for `instants` instants; a larger request may still retry the feed.
    Costly { instants: usize },
}

pub(crate) struct Feed {
    shape: Shape,
    items: BTreeMap<u32, Vec<Revision>>,
    links: Vec<Link>,
    links_of: HashMap<u32, Vec<usize>>,
}

impl Feed {
    pub(crate) async fn read<T: Transport>(
        transport: &T,
        project: &str,
        profile: &Profile,
        shape: Shape,
        instants: usize,
    ) -> Result<FeedRead, AppError> {
        match Self::try_read(transport, project, profile, shape, instants).await {
            Err(e) if falls_back(&e) || e.code == ErrorCode::QueryTooLarge => Ok(FeedRead::Refused),
            answer => answer,
        }
    }

    async fn try_read<T: Transport>(
        transport: &T,
        project: &str,
        profile: &Profile,
        shape: Shape,
        instants: usize,
    ) -> Result<FeedRead, AppError> {
        let costly = Ok(FeedRead::Costly { instants });
        let f = &profile.fields;
        let query = format!(
            "SELECT {} FROM WorkItems WHERE {} = @project",
            wiql::field(&f.id)?,
            wiql::field(&f.project)?
        );
        let current: HashSet<u32> = query_ids(transport, Some(query))
            .await?
            .into_iter()
            .collect();
        // Minimum requests the per-day method would send (one WIQL query plus batches per instant).
        let mut budget = instants * (1 + current.len().div_ceil(BATCH_SIZE));

        let mut items: BTreeMap<u32, Vec<Revision>> = BTreeMap::new();
        let mut fields = shape.columns.clone();
        fields.extend([AUTHORIZED_DATE.into(), IS_DELETED.into()]);
        let params = [
            ("fields", fields.join(",")),
            ("includeDeleted", "true".into()),
        ];
        let whole = pages(
            transport,
            REVISIONS,
            &params,
            &mut budget,
            |r: WireRevision| {
                let at = date(field(&r.fields, AUTHORIZED_DATE))?;
                let revision = shape.revision(at, r.rev, &r.fields);
                items.entry(r.id).or_default().push(revision);
                Ok(())
            },
        );
        if !whole.await? {
            return costly;
        }

        let mut links: Vec<Link> = Vec::new();
        let mut known = HashMap::new();
        let whole = pages(transport, LINKS, &[], &mut budget, |l: LinkEvent| {
            let a = l.attributes;
            let end = |p: &DependencyLink| p.forward == a.link_type || p.reverse == a.link_type;
            let Some(pair) = shape.pairs.iter().position(end) else {
                return Ok(());
            };
            let (from, to) = if shape.pairs[pair].forward == a.link_type {
                (a.source_id, a.target_id)
            } else {
                (a.target_id, a.source_id)
            };
            let at =
                ticks(&a.changed_date).ok_or_else(|| unusable("a link has no readable date"))?;
            // Include project IDs: moving an item to another project removes and recreates the link at the same instant.
            let key = (pair, from, to, a.source_project_id, a.target_project_id);
            let n = *known.entry(key).or_insert_with(|| {
                links.push(Link {
                    pair,
                    from,
                    to,
                    events: Vec::new(),
                });
                links.len() - 1
            });
            links[n].events.push((at, a.is_active));
            Ok(())
        });
        if !whole.await? {
            return costly;
        }
        for link in &mut links {
            link.events.sort_by_key(|(at, _)| *at);
        }

        for list in items.values_mut() {
            list.sort_by_key(|r| (r.at, r.rev));
        }
        let complete = current.iter().all(|id| items.contains_key(id));
        // `project` may be a GUID or an old name that revisions do not carry; fall back if nothing matches it.
        let project = project.trim().to_lowercase();
        let ours = |r: &Revision| {
            let name = r.values[PROJECT_COLUMN].as_str();
            name.is_some_and(|n| n.to_lowercase() == project)
        };
        let latest = |id: &u32| items.get(id).and_then(|l| l.last()).is_some_and(ours);
        let named = items.is_empty() || items.values().flatten().any(ours);
        if !complete || !named || !current.iter().all(latest) {
            return Ok(FeedRead::Refused);
        }
        // The project feed omits revisions spent in another project; link changes do not bump `rev`, so a gap means the item moved.
        let partial: Vec<u32> = items
            .iter()
            .filter(|(id, list)| {
                let left = !current.contains(id) && list.last().is_some_and(|r| !r.gone);
                left || !contiguous(list)
            })
            .map(|(id, _)| *id)
            .collect();
        let dependency = |l: &&Link| l.pair + 1 < shape.pairs.len();
        let outside: HashSet<u32> = links
            .iter()
            .filter(dependency)
            .filter(|l| items.contains_key(&l.to) && !items.contains_key(&l.from))
            .map(|l| l.from)
            .collect();
        let lookups = partial.len() + outside.len();
        if lookups > MAX_LOOKUPS {
            return Ok(FeedRead::Refused);
        }
        if 2 * lookups > budget {
            return costly;
        }
        let wanted: Vec<u32> = partial.iter().chain(&outside).copied().collect();
        let found: Vec<(u32, Option<History>)> = stream::iter(wanted)
            .map(|id| history_of(transport, id))
            .buffered(LOOKUP_CONCURRENCY)
            .try_collect()
            .await?;
        for (id, history) in found {
            let Some(history) = history else {
                // Unreadable outside predecessors are omitted, matching the per-day method.
                if outside.contains(&id) {
                    continue;
                }
                return Ok(FeedRead::Refused);
            };
            let list = items.entry(id).or_default();
            history.complete(&shape, list)?;
        }

        for list in items.values_mut() {
            list.dedup_by(|next, kept| next.gone == kept.gone && next.values == kept.values);
        }
        let mut links_of: HashMap<u32, Vec<usize>> = HashMap::new();
        for (n, l) in links.iter().enumerate() {
            links_of.entry(l.from).or_default().push(n);
            links_of.entry(l.to).or_default().push(n);
        }
        Ok(FeedRead::Ready(Arc::new(Feed {
            shape,
            items,
            links,
            links_of,
        })))
    }

    pub(crate) fn selected(&self, selection: &Selection, at: i64) -> Vec<WorkItem> {
        self.items
            .iter()
            .filter_map(|(id, list)| Some((*id, revision_at(list, at)?)))
            .filter(|(_, r)| {
                selection.matches(|field| {
                    let n = self.shape.columns.iter().position(|c| c == field)?;
                    r.values[n].as_str()
                })
            })
            .map(|(id, r)| self.work_item(id, r, at))
            .collect()
    }

    pub(crate) fn items(&self, ids: &[u32], at: i64) -> Vec<WorkItem> {
        ids.iter()
            .filter_map(|id| {
                let r = revision_at(self.items.get(id)?, at)?;
                Some(self.work_item(*id, r, at))
            })
            .collect()
    }

    fn work_item(&self, id: u32, r: &Revision, at: i64) -> WorkItem {
        let columns = self.shape.columns.iter().cloned();
        let mut relations = Vec::new();
        for n in self.links_of.get(&id).into_iter().flatten() {
            let l = &self.links[*n];
            if !l.active(at) {
                continue;
            }
            let pair = &self.shape.pairs[l.pair];
            let (rel, other) = if l.from == id {
                (&pair.forward, l.to)
            } else {
                (&pair.reverse, l.from)
            };
            relations.push(Relation {
                rel: rel.clone(),
                url: other.to_string(),
                attributes: Map::new(),
            });
        }
        WorkItem {
            id,
            rev: Some(r.rev),
            fields: columns.zip(r.values.iter().cloned()).collect(),
            relations,
        }
    }
}

fn revision_at(list: &[Revision], at: i64) -> Option<&Revision> {
    let n = list.partition_point(|r| r.at <= at);
    list[..n].last().filter(|r| !r.gone)
}

async fn pages<T: Transport, R: DeserializeOwned>(
    transport: &T,
    resource: &str,
    params: &[(&str, String)],
    budget: &mut usize,
    mut take: impl FnMut(R) -> Result<(), AppError>,
) -> Result<bool, AppError> {
    let mut token: Option<String> = None;
    let mut rows = 0;
    loop {
        if rows > MAX_ROWS {
            return Err(unusable("it is too large"));
        }
        if *budget == 0 {
            return Ok(false);
        }
        *budget -= 1;
        let mut query: Vec<(&str, &str)> = params.iter().map(|(k, v)| (*k, v.as_str())).collect();
        query.extend(token.as_deref().map(|t| ("continuationToken", t)));
        let bytes = transport.get(&Scope::Project, resource, &query).await?;
        let page: FeedPage<R> = decode(&bytes, resource)?;
        rows += page.values.len();
        page.values.into_iter().try_for_each(&mut take)?;
        if page.is_last_batch {
            return Ok(true);
        }
        if page.continuation_token.is_none() || page.continuation_token == token {
            return Err(unusable("it does not say where the next page starts"));
        }
        token = page.continuation_token;
    }
}

fn contiguous(list: &[Revision]) -> bool {
    let mut revs: Vec<u32> = list.iter().map(|r| r.rev).collect();
    revs.sort_unstable();
    revs.dedup();
    revs.iter().zip(1..).all(|(rev, n)| *rev == n)
}

struct History {
    revisions: Vec<WireRevision>,
    saved: HashMap<u32, Value>,
}

impl History {
    // Single-item revisions omit `System.AuthorizedDate`, so `updates` supplies it.
    // Falls back to `System.ChangedDate` when absent (accurate for UI moves, too early for backdated imports).
    fn complete(self, shape: &Shape, list: &mut Vec<Revision>) -> Result<(), AppError> {
        let known: HashSet<u32> = list.iter().map(|r| r.rev).collect();
        for r in self.revisions {
            if known.contains(&r.rev) {
                continue;
            }
            let saved = self.saved.get(&r.rev);
            let at = date(saved.or_else(|| field(&r.fields, CHANGED_DATE)))?;
            list.push(shape.revision(at, r.rev, &r.fields));
        }
        if !contiguous(list) {
            return Err(unusable("the revisions of an item are not complete"));
        }
        list.sort_by_key(|r| (r.at, r.rev));
        Ok(())
    }
}

async fn history_of<T: Transport>(
    transport: &T,
    id: u32,
) -> Result<(u32, Option<History>), AppError> {
    let number = |r: &WireRevision| r.rev;
    let revisions = match item_rows(transport, id, "revisions", number).await {
        Ok(found) => found,
        Err(e) if matches!(e.code, ErrorCode::Forbidden | ErrorCode::NotFound) => {
            return Ok((id, None))
        }
        Err(e) => return Err(e),
    };
    let updates = item_rows(transport, id, "updates", |u: &Update| u.id).await?;
    let mut saved = HashMap::new();
    for mut u in updates {
        let date = u.fields.remove(AUTHORIZED_DATE).and_then(|c| c.new_value);
        if let Some(date) = date {
            saved.entry(u.rev).or_insert(date);
        }
    }
    Ok((id, Some(History { revisions, saved })))
}

async fn item_rows<T: Transport, R: DeserializeOwned>(
    transport: &T,
    id: u32,
    what: &str,
    number: impl Fn(&R) -> u32,
) -> Result<Vec<R>, AppError> {
    let resource = format!("wit/workItems/{id}/{what}");
    let top = LOOKUP_PAGE.to_string();
    let mut out: Vec<R> = Vec::new();
    for _ in 0..MAX_LOOKUP_PAGES {
        let skip = out.len().to_string();
        let query = [("$top", top.as_str()), ("$skip", skip.as_str())];
        let bytes = transport.get(&Scope::Collection, &resource, &query).await?;
        let page: List<R> = decode(&bytes, "wit/workItems")?;
        if let (Some(last), Some(first)) = (out.last(), page.value.first()) {
            if number(first) <= number(last) {
                return Err(unusable("the pages of an item do not advance"));
            }
        }
        let read = page.value.len();
        out.extend(page.value);
        if read < LOOKUP_PAGE {
            return Ok(out);
        }
    }
    Err(unusable("an item has too many revisions"))
}
