use std::collections::{HashMap, HashSet};

use crate::domain::error::AppError;
use crate::domain::profile::Profile;
use crate::domain::settings::{ProjectOverlay, Target};
use crate::domain::work_item::{Dependency, StateCategory, WorkItem};

use super::discovery::WIQL_LINK_TYPE;
use super::fetch::{
    check_query_len, fetch_batches, is_query_limit, parent_of, str_field, target_id,
};
use super::transport::Transport;
use super::wiql::{self, field as wiql_field, quote as wiql_quote};
use super::wire::WorkItem as WireItem;

/// Types hidden in the profile or on no level (tasks, mostly). They are loaded only to
/// judge links; the page tells them apart by type using the profile (`src/domain/linkItems.ts`).
/// Any type in the project overlay's hidden types is always left out: for a type hidden only
/// in the overlay, the page cannot see the overlay and would draw it as cards; for types also
/// hidden in the profile or on no level, listing them in the overlay turns off reading their
/// links for that project.
fn link_only_types<'a>(profile: &'a Profile, overlay: &ProjectOverlay) -> Vec<&'a str> {
    let has = |list: &[String], t: &str| list.iter().any(|x| x == t);
    let shown = |t: &str| {
        !has(&profile.hidden_types, t)
            && (profile.level_of(t).is_some() || has(&profile.dependency_types, t))
    };
    profile
        .types
        .iter()
        .map(|t| t.name.as_str())
        .filter(|t| !shown(t) && !has(&overlay.hidden_types, t))
        .collect()
}

fn is_closed(c: StateCategory) -> bool {
    matches!(c, StateCategory::Completed | StateCategory::Removed)
}

/// A state name is excluded in WIQL only when every profile type that defines it puts it
/// in a completed or removed category, because one name can mean different things on two
/// types. Ambiguous names pass the query and are judged by type after loading.
fn closed_states(profile: &Profile) -> Vec<&str> {
    let states = || profile.types.iter().flat_map(|t| &t.states);
    let same = |a: &str, b: &str| a.to_lowercase() == b.to_lowercase();
    let mut out: Vec<&str> = Vec::new();
    for s in states() {
        let closed = states()
            .filter(|o| same(&o.name, &s.name))
            .all(|o| is_closed(o.category));
        if closed && !out.iter().any(|o| same(o, &s.name)) {
            out.push(&s.name);
        }
    }
    out
}

/// Asks for every open dependency link in the project without filtering by work item type,
/// leaving type checks until after loading so everything fits in one request. Microsoft's
/// WIQL reference joins source, link, and target conditions in a `WorkItemLinks` query only
/// with `AND`, so matching "either end is one of these types" would need an `OR` across
/// source and target or a second query. Closed states use `<>` to match Microsoft's link
/// query example.
fn link_query(profile: &Profile) -> Result<Option<String>, AppError> {
    let kinds: Vec<String> = profile
        .links
        .dependencies
        .iter()
        .filter(|d| !d.forward.trim().is_empty())
        .map(|d| format!("[{WIQL_LINK_TYPE}] = {}", wiql_quote(&d.forward)))
        .collect();
    if kinds.is_empty() {
        return Ok(None);
    }
    let f = &profile.fields;
    let project = wiql_field(&f.project)?;
    let state = wiql_field(&f.state)?;
    let closed = closed_states(profile);
    let end = |side: &str| -> String {
        let mut c = format!("[{side}].{project} = @project");
        for name in &closed {
            c.push_str(&format!(" AND [{side}].{state} <> {}", wiql_quote(name)));
        }
        c
    };
    let q = format!(
        "SELECT {id} FROM WorkItemLinks WHERE ({source}) AND ({kinds}) AND ({target}) MODE (MustContain)",
        id = wiql_field(&f.id)?,
        source = end("Source"),
        kinds = kinds.join(" OR "),
        target = end("Target"),
    );
    Ok(Some(q))
}

/// Loads unshown items (such as tasks, which built-in presets put on a level and hide)
/// that sit on open dependency links. A dependency can end on such an item, and dropping it
/// would make a waiting story look ready. Uses one `WorkItemLinks` query and fetches only
/// items that matter, since a project can have many more tasks than stories.
///
/// An item counts only if its parent chain reaches an already loaded item, so team scope,
/// area path and WIQL filter apply through the parent card rather than the task's own area.
/// Links whose other end is outside stay in `outside_dependencies`, as story links do.
pub(crate) async fn linked_items<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    loaded: &[WireItem],
) -> Result<Vec<WireItem>, AppError> {
    let types = link_only_types(profile, overlay);
    if types.is_empty() {
        return Ok(Vec::new());
    }
    let Some(query) = link_query(profile)? else {
        return Ok(Vec::new());
    };
    let state = |w: &WireItem| str_field(w, &profile.fields.state).unwrap_or_default();
    let shown = |w: &WireItem| {
        let s = state(w);
        !profile.hidden_states.contains(&s) && !overlay.hidden_states.contains(&s)
    };
    let known: HashMap<u32, &WireItem> = loaded
        .iter()
        .filter(|w| shown(w))
        .map(|w| (w.id, w))
        .collect();
    if known.is_empty() {
        return Ok(Vec::new());
    }
    check_query_len(query.chars().count())?;
    let answer = wiql::query(transport, query).await?;
    let pairs: Vec<(u32, u32)> = answer
        .work_item_relations
        .iter()
        .filter_map(|r| Some((r.source.as_ref()?.id, r.target.as_ref()?.id)))
        .collect();

    // Loaded items list their children in `relations`, so a pair with neither end loaded
    // nor related to a loaded item belongs to other teams and is skipped. Known limit:
    // a link between two items that are both nested under another unshown item is missed.
    let related: HashSet<u32> = known
        .values()
        .flat_map(|w| &w.relations)
        .filter_map(|r| target_id(&r.url))
        .collect();
    let near = |id: &u32| known.contains_key(id) || related.contains(id);
    let mut seen: HashSet<u32> = known.keys().copied().collect();
    let mut wanted: Vec<u32> = pairs
        .iter()
        .filter(|(p, s)| near(p) || near(s))
        .flat_map(|&(p, s)| [p, s])
        .filter(|id| seen.insert(*id))
        .collect();

    let link_only = |w: &WireItem| {
        let f = &profile.fields;
        let item_type = str_field(w, &f.item_type).unwrap_or_default();
        let project = str_field(w, &f.project).unwrap_or_default();
        types.contains(&item_type.as_str())
            && project.eq_ignore_ascii_case(target.project.trim())
            && shown(w)
    };
    let mut found: HashMap<u32, WireItem> = HashMap::new();
    // Climb parents because a task can sit under another unshown item; bounded like `add_ancestors`.
    for _ in 0..=profile.levels.len() {
        if wanted.is_empty() {
            break;
        }
        let batch = fetch_batches(transport, &wanted).await?;
        let usable: Vec<WireItem> = batch.into_iter().filter(|w| link_only(w)).collect();
        wanted = usable
            .iter()
            .filter_map(|w| parent_of(profile, w))
            .filter(|p| seen.insert(*p))
            .collect();
        found.extend(usable.into_iter().map(|w| (w.id, w)));
    }

    let path_up = |id: u32| -> Option<Vec<u32>> {
        let (mut path, mut at) = (Vec::new(), id);
        while !known.contains_key(&at) {
            if path.contains(&at) {
                return None;
            }
            path.push(at);
            at = parent_of(profile, found.get(&at)?)?;
        }
        Some(path)
    };
    // An unknown state counts as open, matching card mapping.
    let open = |id: &u32| {
        let w = known.get(id).copied().or_else(|| found.get(id));
        w.is_some_and(|w| {
            let item_type = str_field(w, &profile.fields.item_type).unwrap_or_default();
            !profile
                .category_of(&item_type, &state(w))
                .is_some_and(is_closed)
        })
    };
    let mut keep: HashSet<u32> = HashSet::new();
    for (p, s) in &pairs {
        if let (true, Some(a), Some(b)) = (open(p) && open(s), path_up(*p), path_up(*s)) {
            keep.extend(a.into_iter().chain(b));
        }
    }
    let mut out: Vec<WireItem> = found
        .into_values()
        .filter(|w| keep.contains(&w.id))
        .collect();
    out.sort_by_key(|w| w.id);
    Ok(out)
}

pub(crate) fn unread_warning(e: &AppError) -> String {
    if is_query_limit(e) {
        return "Dependency links to items that are not shown, such as tasks, could not be read \
                because the project has more than the server's limit of 20,000 links. A card \
                waiting only on such an item can show as ready."
            .into();
    }
    format!(
        "Dependency links to items that are not shown, such as tasks, could not be read ({}). \
         A card waiting only on such an item can show as ready.",
        e.message
    )
}

/// Keeps only links with both ends open for link-only items, and drops their outside links.
/// Those items carry all their relations; without this, whether a satisfied link is drawn
/// would depend on another open link on the same task, and links to items elsewhere would
/// appear as outside links of its parent card.
pub(crate) fn keep_open_links(
    linked: &HashSet<u32>,
    items: &[WorkItem],
    dependencies: &mut Vec<Dependency>,
    outside: &mut Vec<Dependency>,
) {
    if linked.is_empty() {
        return;
    }
    let touches = |d: &Dependency| linked.contains(&d.predecessor) || linked.contains(&d.successor);
    let open: HashSet<u32> = items
        .iter()
        .filter(|i| !is_closed(i.state_category))
        .map(|i| i.id)
        .collect();
    dependencies
        .retain(|d| !touches(d) || (open.contains(&d.predecessor) && open.contains(&d.successor)));
    outside.retain(|d| !touches(d));
}
