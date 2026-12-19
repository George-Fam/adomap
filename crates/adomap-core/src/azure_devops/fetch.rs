//! Fetch: WIQL built from the profile, the team and the project overlay (level types and
//! dependency types, hidden types of both excluded, the team's area paths, the overlay's area
//! path and `wiql_filter` appended), then `workitemsbatch` by 200 with relations, then the
//! team's sprints. Mapping to `WorkItem` uses only the profile's field and link names.
//!
//! Team scope: `target.team`, or the project's default team when it is empty (the team
//! settings routes without a team segment). Its area paths come from
//! `work/teamsettings/teamfieldvalues`, its sprints (the columns) from
//! `work/teamsettings/iterations`. When either is refused or missing (older server, no
//! permission, unknown team), that part falls back to the project scope, as before teams were
//! read, and `Snapshot.warnings` says so.
//!
//! The batch asks for relations, so it cannot also list `fields` (see `wire::BatchRequest`):
//! the server returns every field, and optional values are read only when the profile names
//! their field. An absent or wrongly typed optional value becomes `None`, never an error.
use std::collections::HashSet;

use serde_json::Value;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::settings::{ProjectOverlay, Target};
use crate::domain::work_item::{Dependency, Iteration, Snapshot, StateCategory, WorkItem};
use crate::presets;

use super::transport::{Scope, Transport};
use super::wiql::{self, decode, field as wiql_field, quote as wiql_quote};
use super::wire::WorkItem as WireItem;
use super::wire::{
    BatchRequest, ClassificationNode, List, NodeAttributes, TeamFieldValues, TeamIteration,
};

const ITERATION_DEPTH: &str = "10";
const TEAM_ITERATIONS: &str = "work/teamsettings/iterations";
const TEAM_FIELD_VALUES: &str = "work/teamsettings/teamfieldvalues";

/// The items of `target`'s project that `profile`, the team and `overlay` select, their
/// links, and the team's sprints.
pub async fn fetch_all<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
) -> Result<Snapshot, AppError> {
    let team = TeamScope::of(target);
    let mut warnings = Vec::new();
    let areas = match team_areas(transport, &team.scope, profile).await {
        Ok(areas) => Some(areas),
        Err(e) if falls_back(&e) => {
            warnings.push(format!(
                "The area paths of {} are unavailable ({}); showing the whole project's work items.",
                team.label, e.message
            ));
            None
        }
        Err(e) => return Err(e),
    };
    let mut query = build_wiql(profile, overlay, areas.as_ref().map(|a| a.clause.as_str()))?;
    let too_long = query.as_ref().is_some_and(|q| q.len() > MAX_WIQL_CHARS);
    if areas.is_some_and(|a| a.values > MAX_TEAM_AREAS || too_long) {
        warnings.push(format!(
            "{} has too many area paths to filter by; showing the whole project's work items.",
            capitalized(&team.label)
        ));
        query = build_wiql(profile, overlay, None)?;
    }
    let ids = query_ids(transport, query).await?;
    let wire_items = fetch_batches(transport, &ids).await?;
    let (items, dependencies) = map_items(target, profile, overlay, &wire_items);
    // Items are the point of a refresh: missing iterations degrade the columns, not the fetch.
    let iterations = match team_iterations(transport, &team.scope).await {
        Ok(iterations) => iterations,
        Err(e) => {
            warnings.push(format!(
                "The sprints of {} are unavailable ({}); showing the project's iterations.",
                team.label, e.message
            ));
            fetch_iterations(transport).await.unwrap_or_else(|e| {
                warnings.push(format!("Iterations are unavailable: {}", e.message));
                Vec::new()
            })
        }
    };
    Ok(Snapshot {
        items,
        dependencies,
        iterations,
        warnings,
    })
}

/// Where the team settings are read, and how the warnings name the team.
struct TeamScope {
    scope: Scope,
    label: String,
}

impl TeamScope {
    /// The target's team; the project route (the default team) when it names none.
    fn of(target: &Target) -> Self {
        match target.team.trim() {
            "" => TeamScope {
                scope: Scope::Project,
                label: "the default team".into(),
            },
            t => TeamScope {
                scope: Scope::Team(t.to_string()),
                label: format!("team {t}"),
            },
        }
    }
}

/// Team settings errors worth falling back from: the server answered, but would not or could
/// not serve them (401, 403, 404, another refusal, a body that does not fit, a 5xx). Network,
/// TLS and allowlist errors stop the fetch: the WIQL query would fail the same way.
fn falls_back(e: &AppError) -> bool {
    matches!(
        e.code,
        ErrorCode::Auth
            | ErrorCode::Forbidden
            | ErrorCode::NotFound
            | ErrorCode::Server
            | ErrorCode::Unexpected
            | ErrorCode::InvalidInput
    )
}

/// Microsoft documents a 32K-character limit on WIQL text; stay under it.
const MAX_WIQL_CHARS: usize = 32_000;
/// More team field values than this are not sent as a filter (a query of hundreds of `OR`s
/// is slow on the server even under the length limit).
const MAX_TEAM_AREAS: usize = 500;

/// The team's area condition and how many values it holds.
struct TeamAreas {
    clause: String,
    values: usize,
}

fn capitalized(s: &str) -> String {
    let mut c = s.chars();
    c.next()
        .map(|f| f.to_uppercase().chain(c).collect())
        .unwrap_or_default()
}

/// The team's area paths as a WIQL condition (`team_area_clause`).
async fn team_areas<T: Transport>(
    transport: &T,
    scope: &Scope,
    profile: &Profile,
) -> Result<TeamAreas, AppError> {
    let bytes = transport.get(scope, TEAM_FIELD_VALUES, &[]).await?;
    let team: TeamFieldValues = decode(&bytes, TEAM_FIELD_VALUES)?;
    Ok(TeamAreas {
        clause: team_area_clause(&team, area_field(profile).as_deref())?,
        values: team.values.len(),
    })
}

/// `([field] UNDER 'a' OR [field] = 'b')`: `UNDER` for a value that includes its children,
/// but only when the team field is the area path field the fetch uses (`area_field`), as
/// `UNDER` works on tree paths only. Another team field (a custom one) gets `=` for every
/// value. The field reference comes from the server and is checked like a profile's (no
/// brackets).
fn team_area_clause(team: &TeamFieldValues, area_field: Option<&str>) -> Result<String, AppError> {
    let server = |m: &str| AppError::new(ErrorCode::Server, m);
    let name = team
        .field
        .as_ref()
        .ok_or_else(|| server("the team settings name no team field"))?;
    let field = wiql_field(&name.reference_name)
        .map_err(|_| server("the team field is not a valid field reference"))?;
    if team.values.is_empty() {
        return Err(server("the team has no area paths"));
    }
    let is_tree = area_field.is_some_and(|a| a.eq_ignore_ascii_case(&name.reference_name));
    let terms: Vec<String> = team
        .values
        .iter()
        .map(|v| {
            let op = if v.include_children && is_tree {
                "UNDER"
            } else {
                "="
            };
            format!("{field} {op} {}", wiql_quote(&v.value))
        })
        .collect();
    Ok(format!("({})", terms.join(" OR ")))
}

/// The team's sprints, in the server's order. An empty list is a team without sprints.
async fn team_iterations<T: Transport>(
    transport: &T,
    scope: &Scope,
) -> Result<Vec<Iteration>, AppError> {
    let bytes = transport.get(scope, TEAM_ITERATIONS, &[]).await?;
    let list: List<TeamIteration> = decode(&bytes, TEAM_ITERATIONS)?;
    Ok(list
        .value
        .into_iter()
        .map(|i| {
            // Item form expected; a node path (`\Atlas\Iteration\Sprint 1`) is converted.
            let path = item_path(&i.path).filter(|_| i.path.starts_with('\\'));
            iteration(path.unwrap_or(i.path), i.name, i.attributes.as_ref())
        })
        .collect())
}

fn iteration(path: String, name: String, attributes: Option<&NodeAttributes>) -> Iteration {
    Iteration {
        path,
        name,
        start: attributes.and_then(|a| a.start_date.clone()),
        finish: attributes.and_then(|a| a.finish_date.clone()),
    }
}

/// Checks that the extra WIQL filter stays inside the `AND ( ... )` it is wrapped in:
/// parentheses balanced and never closed below zero, outside closed string literals.
/// Otherwise an imported profile could write `) OR (` and lift the `@project` scope.
fn check_wiql_filter(filter: &str) -> Result<(), AppError> {
    let refused = |why: &str| {
        AppError::new(
            ErrorCode::InvalidInput,
            format!("The project's WIQL filter is refused: {why}. Fix it in the profile editor."),
        )
    };
    let mut depth = 0usize;
    let mut quote: Option<char> = None;
    for c in filter.chars() {
        match quote {
            // A doubled quote ('') closes and reopens the literal, which this handles too.
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None => match c {
                '\'' | '"' => quote = Some(c),
                '(' => depth += 1,
                ')' => {
                    depth = depth
                        .checked_sub(1)
                        .ok_or_else(|| refused("a ')' closes more than it opens"))?;
                }
                ';' => return Err(refused("it holds a ';'")),
                _ => {}
            },
        }
    }
    if quote.is_some() {
        return Err(refused("a string literal is not closed"));
    }
    if depth != 0 {
        return Err(refused("a '(' is not closed"));
    }
    Ok(())
}

/// The area path field for the overlay's area path: the profile's, or else (a profile from
/// 0.3 names none) the built-in preset's the profile was loaded from, else the first preset
/// naming one. Presets are data, so no field name is written here. The saved profile is not
/// changed.
fn area_field(profile: &Profile) -> Option<String> {
    if let Some(field) = &profile.fields.area_path {
        return Some(field.clone());
    }
    let presets = presets::builtin();
    let own = presets.iter().filter(|p| p.origin == profile.origin);
    own.chain(presets.iter())
        .find_map(|p| p.fields.area_path.clone())
}

/// `Ok(None)` when the profile has no visible type (nothing to query). `team_areas`: the
/// team's area condition (`team_area_clause`), ANDed like the overlay's filters.
fn build_wiql(
    profile: &Profile,
    overlay: &ProjectOverlay,
    team_areas: Option<&str>,
) -> Result<Option<String>, AppError> {
    let hidden = |t: &String| profile.hidden_types.contains(t) || overlay.hidden_types.contains(t);
    let mut types: Vec<&str> = Vec::new();
    // Dependency types may sit outside every level; the Blockers view still needs them.
    let level_types = profile.levels.iter().flat_map(|l| l.types.iter());
    for t in level_types.chain(profile.dependency_types.iter()) {
        if !hidden(t) && !types.contains(&t.as_str()) {
            types.push(t);
        }
    }
    if types.is_empty() {
        return Ok(None);
    }
    let list = types
        .iter()
        .map(|t| wiql_quote(t))
        .collect::<Vec<_>>()
        .join(", ");
    let f = &profile.fields;
    let mut q = format!(
        "SELECT {} FROM WorkItems WHERE {} = @project AND {} IN ({})",
        wiql_field(&f.id)?,
        wiql_field(&f.project)?,
        wiql_field(&f.item_type)?,
        list
    );
    if let Some(clause) = team_areas {
        q.push_str(&format!(" AND {clause}"));
    }
    let area = overlay.area_path.trim();
    if !area.is_empty() {
        let Some(field) = area_field(profile) else {
            return Err(AppError::new(
                ErrorCode::InvalidInput,
                "The project has an area path, but the profile names no area path field. Set \
                 it in the profile editor.",
            ));
        };
        q.push_str(&format!(
            " AND {} UNDER {}",
            wiql_field(&field)?,
            wiql_quote(area)
        ));
    }
    let filter = overlay.wiql_filter.trim();
    if !filter.is_empty() {
        check_wiql_filter(filter)?;
        q.push_str(&format!(" AND ({filter})"));
    }
    Ok(Some(q))
}

/// Server error code for "WIQL result exceeds the size limit" (typeKey
/// `WorkItemTrackingQueryResultSizeLimitExceededException`). The HTTP layer keeps the body's
/// `message` (which starts with this code) in the error text of a 400, so match on that.
const QUERY_TOO_LARGE_CODE: &str = "VS402337";
const QUERY_TOO_LARGE_TYPE_KEY: &str = "WorkItemTrackingQueryResultSizeLimitExceededException";

/// Turns the server's result-size-limit refusal of the WIQL query into an actionable error;
/// any other error passes through unchanged.
fn query_too_large(e: AppError) -> AppError {
    let is_limit = e.code == ErrorCode::Unexpected
        && e.message.contains("HTTP 400")
        && (e.message.contains(QUERY_TOO_LARGE_CODE)
            || e.message.contains(QUERY_TOO_LARGE_TYPE_KEY));
    if !is_limit {
        return e;
    }
    AppError::new(
        ErrorCode::QueryTooLarge,
        "The project has more work items than the server's query limit (20,000). Narrow the \
         scope with the project's area path or WIQL filter, for example [System.AreaPath] UNDER '...', a \
         state filter or a changed-date filter.",
    )
}

/// The ids `query` (from `build_wiql`) returns; none without a query.
async fn query_ids<T: Transport>(
    transport: &T,
    query: Option<String>,
) -> Result<Vec<u32>, AppError> {
    let Some(query) = query else {
        return Ok(Vec::new());
    };
    let resp = wiql::query(transport, query)
        .await
        .map_err(query_too_large)?;
    let mut seen = HashSet::new();
    Ok(resp
        .work_items
        .iter()
        .map(|r| r.id)
        .filter(|id| seen.insert(*id))
        .collect())
}

async fn fetch_batches<T: Transport>(
    transport: &T,
    ids: &[u32],
) -> Result<Vec<WireItem>, AppError> {
    wiql::work_items(transport, ids, |ids| BatchRequest {
        ids,
        expand: Some("Relations".into()),
        fields: None,
        error_policy: "Omit".into(),
    })
    .await
}

fn str_field(item: &WireItem, name: &str) -> Option<String> {
    item.fields.get(name)?.as_str().map(str::to_string)
}

/// The value of an optional profile field: `None` when the profile names no field.
fn opt_field<'a>(item: &'a WireItem, name: Option<&String>) -> Option<&'a Value> {
    item.fields.get(name?)
}

/// A non-empty string value; any other type is ignored.
fn opt_str(item: &WireItem, name: Option<&String>) -> Option<String> {
    opt_field(item, name)?
        .as_str()
        .filter(|s| !s.trim().is_empty())
        .map(str::to_string)
}

/// A number, or a numeric string; any other type is ignored.
fn opt_f64(item: &WireItem, name: Option<&String>) -> Option<f64> {
    match opt_field(item, name)? {
        Value::Number(n) => n.as_f64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
    .filter(|v: &f64| v.is_finite())
}

/// Identity fields: an object with `displayName` (recent servers) or a plain string.
fn assignee(item: &WireItem, name: &str) -> Option<String> {
    match item.fields.get(name)? {
        Value::String(s) if !s.is_empty() => Some(s.clone()),
        Value::Object(o) => o
            .get("displayName")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string),
        _ => None,
    }
}

fn tags(item: &WireItem, name: &str) -> Vec<String> {
    str_field(item, name)
        .map(|s| {
            s.split(';')
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default()
}

fn target_id(url: &str) -> Option<u32> {
    url.trim_end_matches('/').rsplit('/').next()?.parse().ok()
}

fn map_items(
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
    wire: &[WireItem],
) -> (Vec<WorkItem>, Vec<Dependency>) {
    let f = &profile.fields;
    let mut items = Vec::new();
    let mut kept: Vec<&WireItem> = Vec::new();
    for w in wire {
        let state = str_field(w, &f.state).unwrap_or_default();
        if profile.hidden_states.contains(&state) || overlay.hidden_states.contains(&state) {
            continue;
        }
        let item_type = str_field(w, &f.item_type).unwrap_or_default();
        let state_category = profile
            .category_of(&item_type, &state)
            .unwrap_or(StateCategory::Proposed);
        let parent = w
            .relations
            .iter()
            .find(|r| r.rel == profile.links.parent)
            .and_then(|r| target_id(&r.url));
        items.push(WorkItem {
            id: w.id,
            title: str_field(w, &f.title).unwrap_or_default(),
            item_type,
            state,
            state_category,
            parent,
            iteration: str_field(w, &f.iteration).unwrap_or_default(),
            tags: tags(w, &f.tags),
            points: opt_f64(w, f.points.as_ref()),
            priority: f
                .priority
                .as_ref()
                .and_then(|n| w.fields.get(n))
                .and_then(Value::as_u64)
                .and_then(|p| u8::try_from(p).ok()),
            assignee: assignee(w, &f.assignee),
            url: target.item_url(w.id),
            blocked_reason: opt_str(w, f.blocked_reason.as_ref()),
            external_owner: f.external_owner.as_ref().and_then(|n| assignee(w, n)),
            changed: opt_str(w, f.changed_date.as_ref()),
            state_changed: opt_str(w, f.state_change_date.as_ref()),
            closed: opt_str(w, f.closed_date.as_ref()),
            target: opt_str(w, f.target_date.as_ref()),
            rank: opt_f64(w, f.backlog_rank.as_ref()),
        });
        kept.push(w);
    }

    let ids: HashSet<u32> = items.iter().map(|i| i.id).collect();
    let mut seen = HashSet::new();
    let mut deps = Vec::new();
    for w in kept {
        for r in &w.relations {
            let Some(other) = target_id(&r.url) else {
                continue;
            };
            if !ids.contains(&other) {
                continue;
            }
            for link in &profile.links.dependencies {
                let dep = if r.rel == link.forward {
                    Dependency {
                        predecessor: w.id,
                        successor: other,
                    }
                } else if r.rel == link.reverse {
                    Dependency {
                        predecessor: other,
                        successor: w.id,
                    }
                } else {
                    continue;
                };
                if seen.insert((dep.predecessor, dep.successor)) {
                    deps.push(dep);
                }
            }
        }
    }
    (items, deps)
}

async fn fetch_iterations<T: Transport>(transport: &T) -> Result<Vec<Iteration>, AppError> {
    let bytes = transport
        .get(
            &Scope::Project,
            "wit/classificationnodes/Iterations",
            &[("$depth", ITERATION_DEPTH)],
        )
        .await?;
    let root: ClassificationNode = decode(&bytes, "wit/classificationnodes/Iterations")?;
    let mut out = Vec::new();
    for child in &root.children {
        flatten(child, &root.name, &mut out);
    }
    Ok(out)
}

/// Depth first. The node's `path` (`\Atlas\Iteration\Sprint 1`) is converted to item form by
/// dropping the structure-name segment; without a path it is built from the parent's.
fn flatten(node: &ClassificationNode, parent_path: &str, out: &mut Vec<Iteration>) {
    let path = match node.path.as_deref().and_then(item_path) {
        Some(p) => p,
        None => format!("{parent_path}\\{}", node.name),
    };
    out.push(iteration(
        path.clone(),
        node.name.clone(),
        node.attributes.as_ref(),
    ));
    for c in &node.children {
        flatten(c, &path, out);
    }
}

/// `\Atlas\Iteration\Sprint 1` -> `Atlas\Sprint 1`.
fn item_path(node_path: &str) -> Option<String> {
    let segs: Vec<&str> = node_path.split('\\').filter(|s| !s.is_empty()).collect();
    if segs.len() < 3 {
        return None;
    }
    let mut parts = vec![segs[0]];
    parts.extend(&segs[2..]);
    Some(parts.join("\\"))
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use serde_json::json;

    use super::*;
    use crate::azure_devops::transport::PostEndpoint;
    use crate::azure_devops::wire::{FieldRef, TeamFieldValue};
    use crate::domain::profile::{DependencyLink, Level, LinkMap, StateDef, TypeDef};
    use crate::domain::settings::Connection;
    use crate::presets;

    type GetCall = (Scope, String, Vec<(String, String)>);
    type BatchFn = Box<dyn Fn(&[u32]) -> Value + Send + Sync>;
    type Body = Result<Vec<u8>, AppError>;

    struct Fake {
        wiql: Vec<u8>,
        wiql_error: Option<AppError>,
        batches: BatchFn,
        iterations: Vec<u8>,
        /// `work/teamsettings/iterations` and `teamfieldvalues`; refused (404) by default.
        team_iterations: Body,
        team_fields: Body,
        posts: Mutex<Vec<(PostEndpoint, Value)>>,
        gets: Mutex<Vec<GetCall>>,
    }

    fn not_found() -> Body {
        Err(AppError::new(ErrorCode::NotFound, "Not found."))
    }

    fn body(v: Value) -> Body {
        Ok(v.to_string().into_bytes())
    }

    impl Fake {
        fn new(ids: &[u32], batches: impl Fn(&[u32]) -> Value + Send + Sync + 'static) -> Self {
            let refs: Vec<Value> = ids.iter().map(|i| json!({ "id": i })).collect();
            Fake {
                wiql: json!({ "workItems": refs }).to_string().into_bytes(),
                wiql_error: None,
                batches: Box::new(batches),
                iterations:
                    json!({ "name": "Atlas", "path": "\\Atlas\\Iteration", "children": [] })
                        .to_string()
                        .into_bytes(),
                team_iterations: not_found(),
                team_fields: not_found(),
                posts: Mutex::new(vec![]),
                gets: Mutex::new(vec![]),
            }
        }

        fn wiql_text(&self) -> String {
            let posts = self.posts.lock().unwrap();
            posts[0].1["query"].as_str().unwrap().to_string()
        }

        /// (scope, resource) of each GET, in order.
        fn get_targets(&self) -> Vec<(Scope, String)> {
            let gets = self.gets.lock().unwrap();
            gets.iter()
                .map(|(s, r, _)| (s.clone(), r.clone()))
                .collect()
        }
    }

    impl Transport for Fake {
        async fn get(
            &self,
            scope: &Scope,
            resource: &str,
            query: &[(&str, &str)],
        ) -> Result<Vec<u8>, AppError> {
            self.gets.lock().unwrap().push((
                scope.clone(),
                resource.to_string(),
                query
                    .iter()
                    .map(|(a, b)| (a.to_string(), b.to_string()))
                    .collect(),
            ));
            match resource {
                TEAM_ITERATIONS => self.team_iterations.clone(),
                TEAM_FIELD_VALUES => self.team_fields.clone(),
                _ => {
                    assert_eq!(*scope, Scope::Project);
                    Ok(self.iterations.clone())
                }
            }
        }

        async fn post(&self, endpoint: PostEndpoint, body: &Value) -> Result<Vec<u8>, AppError> {
            self.posts.lock().unwrap().push((endpoint, body.clone()));
            match endpoint {
                PostEndpoint::Wiql => match &self.wiql_error {
                    Some(e) => Err(e.clone()),
                    None => Ok(self.wiql.clone()),
                },
                PostEndpoint::WorkItemsBatch => {
                    let ids: Vec<u32> = serde_json::from_value(body["ids"].clone()).unwrap();
                    Ok((self.batches)(&ids).to_string().into_bytes())
                }
            }
        }
    }

    fn state(name: &str, category: StateCategory) -> StateDef {
        StateDef {
            name: name.into(),
            category,
            color: String::new(),
        }
    }

    /// A built-in preset with this test's levels, types, links and field names.
    fn profile() -> Profile {
        let mut p = presets::builtin().remove(0);
        p.levels = vec![
            Level {
                name: "Top".into(),
                types: vec!["Big".into(), "Secret".into()],
            },
            Level {
                name: "Mid".into(),
                types: vec!["O'Neil".into()],
            },
        ];
        p.types = vec![
            TypeDef {
                name: "Big".into(),
                color: String::new(),
                states: vec![
                    state("New", StateCategory::Proposed),
                    state("Doing", StateCategory::InProgress),
                ],
            },
            TypeDef {
                name: "O'Neil".into(),
                color: String::new(),
                states: vec![state("Doing", StateCategory::InProgress)],
            },
        ];
        p.hidden_types = vec!["Secret".into()];
        p.hidden_states = vec!["Gone".into()];
        p.links = LinkMap {
            parent: "Rel.Parent".into(),
            dependencies: vec![DependencyLink {
                forward: "Rel.Succ".into(),
                reverse: "Rel.Pred".into(),
            }],
        };
        p.blocked_states.clear();
        p.dependency_types.clear();
        let f = &mut p.fields;
        f.id = "F.Id".into();
        f.project = "F.Project".into();
        f.title = "F.Title".into();
        f.item_type = "F.Type".into();
        f.state = "F.State".into();
        f.iteration = "F.Iter".into();
        f.tags = "F.Tags".into();
        f.assignee = "F.Who".into();
        f.priority = Some("F.Prio".into());
        f.points = Some("F.Pts".into());
        f.blocked_reason = Some("F.Why".into());
        f.external_owner = Some("F.Owner".into());
        f.changed_date = Some("F.Changed".into());
        f.state_change_date = Some("F.StateChanged".into());
        f.closed_date = Some("F.Closed".into());
        f.target_date = Some("F.Target".into());
        f.backlog_rank = None;
        f.area_path = Some("F.Area".into());
        p
    }

    fn target() -> Target {
        let connection = Connection {
            server_url: "https://devops.example.com/tfs".into(),
            collection: "My Coll".into(),
            ..Connection::default()
        };
        Target::new(connection, "Atlas & Co")
    }

    fn rel(rel: &str, id: u32) -> Value {
        json!({ "rel": rel, "url": format!("https://devops.example.com/_apis/wit/workItems/{id}") })
    }

    fn try_run(f: &Fake, t: &Target, p: &Profile) -> Result<Snapshot, AppError> {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(fetch_all(f, t, p, &ProjectOverlay::default()))
    }

    fn run(f: &Fake, p: &Profile) -> Snapshot {
        try_run(f, &target(), p).unwrap()
    }

    #[test]
    fn wiql_text_from_profile_and_overlay() {
        let mut p = profile();
        let mut o = ProjectOverlay::default();
        assert_eq!(
            build_wiql(&p, &o, None).unwrap().unwrap(),
            "SELECT [F.Id] FROM WorkItems WHERE [F.Project] = @project AND [F.Type] IN ('Big', 'O''Neil')"
        );
        o.wiql_filter = " [F.Tags] CONTAINS 'x' ".into();
        o.area_path = r"Atlas\O'Neil".into();
        assert!(build_wiql(&p, &o, None).unwrap().unwrap().ends_with(
            r"IN ('Big', 'O''Neil') AND [F.Area] UNDER 'Atlas\O''Neil' AND ([F.Tags] CONTAINS 'x')"
        ));
        // The team's area condition comes before the overlay's area path.
        let team = "([T.Area] UNDER 'Atlas\\Web')";
        assert!(build_wiql(&p, &o, Some(team)).unwrap().unwrap().ends_with(&format!(
            r"IN ('Big', 'O''Neil') AND {team} AND [F.Area] UNDER 'Atlas\O''Neil' AND ([F.Tags] CONTAINS 'x')"
        )));
        // A profile from 0.3 names no area path field: the presets' field is used.
        p.fields.area_path = None;
        let preset_field = presets::builtin()[0].fields.area_path.clone().unwrap();
        assert!(build_wiql(&p, &o, None)
            .unwrap()
            .unwrap()
            .contains(&format!(r"AND [{preset_field}] UNDER 'Atlas\O''Neil'")));
        assert_eq!(p.fields.area_path, None);
        o.area_path.clear();
        // Parentheses and quotes inside string literals are fine.
        o.wiql_filter = "([F.Title] CONTAINS ')' OR [F.Title] = 'it''s (\"x')".into();
        assert!(build_wiql(&p, &o, None).is_ok());
        // A filter that could step out of its `AND ( ... )`, or a field name that could
        // step out of its brackets, is refused.
        for bad in [
            "[F.Id] > 0) OR ([F.Id] > 0",
            "[F.Id] > 0) OR [F.Id] > 0 OR (1 = 1",
            "([F.Id] > 0",
            "[F.Title] = 'open",
            "[F.Id] > 0; SELECT",
        ] {
            o.wiql_filter = bad.into();
            let err = build_wiql(&p, &o, None).unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidInput, "{bad}");
        }
        o.wiql_filter.clear();
        p.fields.project = "F.Project] = 1 OR [F.Id".into();
        assert_eq!(
            build_wiql(&p, &o, None).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        p.fields.project = "F.Project".into();
        // Hidden in the profile or in the overlay: both are left out.
        p.hidden_types = vec!["Big".into(), "Secret".into()];
        o.hidden_types = vec!["O'Neil".into()];
        assert!(build_wiql(&p, &o, None).unwrap().is_none());
    }

    #[test]
    fn wiql_includes_dependency_types_outside_levels() {
        let mut p = profile();
        // "Vendor" is in no level; "Big" repeats a level type; "Secret" is hidden.
        p.dependency_types = vec!["Vendor".into(), "Big".into(), "Secret".into()];
        assert!(build_wiql(&p, &ProjectOverlay::default(), None)
            .unwrap()
            .unwrap()
            .ends_with("IN ('Big', 'O''Neil', 'Vendor')"));
    }

    #[test]
    fn null_batch_entries_are_skipped() {
        let f = Fake::new(&[1, 2, 3], |_| {
            json!({ "count": 3, "value": [
                { "id": 1, "fields": { "F.Type": "Big", "F.State": "New" } },
                null,
                { "id": 3, "fields": { "F.Type": "Big", "F.State": "New" } }
            ]})
        });
        let snap = run(&f, &profile());
        assert_eq!(
            snap.items.iter().map(|i| i.id).collect::<Vec<_>>(),
            vec![1, 3]
        );
    }

    #[test]
    fn chunks_of_200() {
        let ids: Vec<u32> = (1..=450).collect();
        let f = Fake::new(&ids, |ids| {
            let v: Vec<Value> = ids
                .iter()
                .map(|i| json!({ "id": i, "fields": { "F.Type": "Big", "F.State": "New", "F.Title": "t" } }))
                .collect();
            json!({ "count": v.len(), "value": v })
        });
        let snap = run(&f, &profile());
        assert_eq!(snap.items.len(), 450);
        let posts = f.posts.lock().unwrap();
        let sizes: Vec<usize> = posts
            .iter()
            .filter(|(e, _)| *e == PostEndpoint::WorkItemsBatch)
            .map(|(_, b)| b["ids"].as_array().unwrap().len())
            .collect();
        assert_eq!(sizes, vec![200, 200, 50]);
        assert_eq!(posts.len(), 4);
        let (_, b) = &posts[1];
        assert_eq!(b["$expand"], "Relations");
        assert_eq!(b["errorPolicy"], "Omit");
        assert!(posts[0].1["query"].as_str().unwrap().contains("@project"));
    }

    #[test]
    fn maps_fields_parent_and_dependencies() {
        let f = Fake::new(&[1, 2, 3, 4], |_| {
            json!({ "value": [
                { "id": 1, "fields": {
                    "F.Type": "Big", "F.State": "Doing", "F.Title": "One",
                    "F.Iter": "Atlas\\Sprint 1", "F.Tags": " a; b ;;c ",
                    "F.Who": { "displayName": "Ann Example", "uniqueName": "x" },
                    "F.Prio": 2, "F.Pts": 3.5 },
                  "relations": [ rel("Rel.Succ", 2), rel("Rel.Pred", 3), rel("Rel.Succ", 99), rel("Rel.Succ", 4) ] },
                { "id": 2, "fields": { "F.Type": "O'Neil", "F.State": "Doing", "F.Who": "Bob" },
                  "relations": [ rel("Rel.Parent", 1), rel("Rel.Pred", 1) ] },
                { "id": 3, "fields": { "F.Type": "Big", "F.State": "Weird" } },
                { "id": 4, "fields": { "F.Type": "Big", "F.State": "Gone" } }
            ]})
        });
        let snap = run(&f, &profile());
        assert_eq!(
            snap.items.iter().map(|i| i.id).collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
        let one = &snap.items[0];
        assert_eq!(one.title, "One");
        assert_eq!(one.state_category, StateCategory::InProgress);
        assert_eq!(one.tags, vec!["a", "b", "c"]);
        assert_eq!(one.assignee.as_deref(), Some("Ann Example"));
        assert_eq!(one.priority, Some(2));
        assert_eq!(one.points, Some(3.5));
        assert_eq!(one.iteration, "Atlas\\Sprint 1");
        assert_eq!(
            one.url,
            "https://devops.example.com/tfs/My%20Coll/Atlas%20%26%20Co/_workitems/edit/1"
        );
        assert_eq!(snap.items[1].parent, Some(1));
        assert_eq!(snap.items[1].assignee.as_deref(), Some("Bob"));
        assert_eq!(snap.items[2].state_category, StateCategory::Proposed);
        // Item 1: forward to 2 (1 before 2), reverse to 3 (3 before 1); 99 is not fetched and
        // 4 is dropped by hidden state. Item 2: reverse to 1 repeats 1 before 2 (deduplicated).
        assert_eq!(
            snap.dependencies,
            vec![
                Dependency {
                    predecessor: 1,
                    successor: 2
                },
                Dependency {
                    predecessor: 3,
                    successor: 1
                },
            ]
        );
    }

    #[test]
    fn optional_fields_mapped_only_when_named_and_tolerant() {
        let f = Fake::new(&[1, 2], |_| {
            json!({ "value": [
                { "id": 1, "fields": {
                    "F.Type": "Big", "F.State": "Doing",
                    "F.Why": "Waiting on a partner", "F.Owner": { "displayName": "Partner Team" },
                    "F.Changed": "2026-01-02T10:00:00Z", "F.StateChanged": "2026-01-01T09:00:00Z",
                    "F.Closed": "2026-01-03T00:00:00Z", "F.Target": "2026-03-01T00:00:00Z",
                    "F.Rank": 1500.5 } },
                { "id": 2, "fields": {
                    "F.Type": "Big", "F.State": "Doing",
                    "F.Why": 42, "F.Owner": "Vendor Desk", "F.Changed": "  ",
                    "F.Closed": { "x": 1 }, "F.Rank": "7" } }
            ]})
        });
        let mut p = profile();
        let snap = run(&f, &p);
        let (one, two) = (&snap.items[0], &snap.items[1]);
        assert_eq!(one.blocked_reason.as_deref(), Some("Waiting on a partner"));
        assert_eq!(one.external_owner.as_deref(), Some("Partner Team"));
        assert_eq!(one.changed.as_deref(), Some("2026-01-02T10:00:00Z"));
        assert_eq!(one.state_changed.as_deref(), Some("2026-01-01T09:00:00Z"));
        assert_eq!(one.closed.as_deref(), Some("2026-01-03T00:00:00Z"));
        assert_eq!(one.target.as_deref(), Some("2026-03-01T00:00:00Z"));
        // The profile names no rank field: the value is not read.
        assert_eq!(one.rank, None);
        // Wrong types and blank text become `None`; a plain string identity is kept.
        assert_eq!(two.blocked_reason, None);
        assert_eq!(two.external_owner.as_deref(), Some("Vendor Desk"));
        assert_eq!(two.changed, None);
        assert_eq!(two.closed, None);
        assert_eq!(two.target, None);

        p.fields.backlog_rank = Some("F.Rank".into());
        let snap = run(&f, &p);
        assert_eq!(snap.items[0].rank, Some(1500.5));
        assert_eq!(snap.items[1].rank, Some(7.0));
    }

    #[test]
    fn iterations_flattened_and_converted() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.iterations = json!({
            "name": "Atlas", "path": "\\Atlas\\Iteration",
            "children": [
                { "name": "Release 1", "path": "\\Atlas\\Iteration\\Release 1",
                  "children": [
                    { "name": "Sprint 1", "path": "\\Atlas\\Iteration\\Release 1\\Sprint 1",
                      "attributes": { "startDate": "2025-01-06T00:00:00Z", "finishDate": "2025-01-17T00:00:00Z" } }
                  ] },
                { "name": "Sprint 2", "path": "\\Atlas\\Iteration\\Sprint 2" }
            ]
        })
        .to_string()
        .into_bytes();
        let snap = run(&f, &profile());
        let paths: Vec<&str> = snap.iterations.iter().map(|i| i.path.as_str()).collect();
        assert_eq!(
            paths,
            vec![
                "Atlas\\Release 1",
                "Atlas\\Release 1\\Sprint 1",
                "Atlas\\Sprint 2"
            ]
        );
        assert_eq!(
            snap.iterations[1].start.as_deref(),
            Some("2025-01-06T00:00:00Z")
        );
        assert_eq!(snap.iterations[2].start, None);
        // The team's sprints are refused here (the fake's default): the project tree is read.
        let gets = f.gets.lock().unwrap();
        assert_eq!(gets[2].1, "wit/classificationnodes/Iterations");
        assert_eq!(gets[2].2, vec![("$depth".to_string(), "10".to_string())]);
        // The WIQL returned no ids, so there is no batch call.
        assert_eq!(f.posts.lock().unwrap().len(), 1);
    }

    #[test]
    fn team_areas_and_sprints_scope_the_fetch() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.team_fields = body(json!({
            "field": { "referenceName": "F.Area" },
            "defaultValue": "Atlas\\Web",
            "values": [
                { "value": "Atlas\\Web", "includeChildren": true },
                { "value": "Atlas\\O'Neil", "includeChildren": false }
            ]
        }));
        f.team_iterations = body(json!({ "count": 2, "value": [
            { "id": "i2", "name": "Sprint 2", "path": "Atlas\\Sprint 2",
              "attributes": { "startDate": "2025-01-20T00:00:00Z", "finishDate": null, "timeFrame": "future" } },
            { "id": "i1", "name": "Sprint 1", "path": "\\Atlas\\Iteration\\Sprint 1" }
        ]}));
        let mut target = target();
        target.team = "Team A".into();
        let snap = try_run(&f, &target, &profile()).unwrap();
        assert!(snap.warnings.is_empty(), "{:?}", snap.warnings);
        assert!(f.wiql_text().ends_with(
            r"IN ('Big', 'O''Neil') AND ([F.Area] UNDER 'Atlas\Web' OR [F.Area] = 'Atlas\O''Neil')"
        ));
        // The team's order is kept; a node path is converted to item form.
        let got: Vec<(&str, &str, Option<&str>)> = snap
            .iterations
            .iter()
            .map(|i| (i.path.as_str(), i.name.as_str(), i.start.as_deref()))
            .collect();
        assert_eq!(
            got,
            vec![
                ("Atlas\\Sprint 2", "Sprint 2", Some("2025-01-20T00:00:00Z")),
                ("Atlas\\Sprint 1", "Sprint 1", None),
            ]
        );
        let team = Scope::Team("Team A".into());
        assert_eq!(
            f.get_targets(),
            vec![
                (team.clone(), TEAM_FIELD_VALUES.to_string()),
                (team, TEAM_ITERATIONS.to_string()),
            ]
        );
    }

    #[test]
    fn team_field_other_than_the_area_path_is_matched_exactly() {
        let team = |field: &str| TeamFieldValues {
            field: Some(FieldRef {
                reference_name: field.into(),
            }),
            values: vec![
                TeamFieldValue {
                    value: "Web".into(),
                    include_children: true,
                },
                TeamFieldValue {
                    value: "Ops".into(),
                    include_children: false,
                },
            ],
        };
        assert_eq!(
            team_area_clause(&team("C.Team"), Some("F.Area")).unwrap(),
            "([C.Team] = 'Web' OR [C.Team] = 'Ops')"
        );
        assert_eq!(
            team_area_clause(&team("f.area"), Some("F.Area")).unwrap(),
            "([f.area] UNDER 'Web' OR [f.area] = 'Ops')"
        );
        assert_eq!(
            team_area_clause(&team("F.Area"), None).unwrap(),
            "([F.Area] = 'Web' OR [F.Area] = 'Ops')"
        );
    }

    #[test]
    fn too_many_team_areas_are_not_sent() {
        let values = |n: usize, len: usize| -> Vec<Value> {
            (0..n)
                .map(|i| json!({ "value": format!("Atlas\\{i:0len$}"), "includeChildren": true }))
                .collect()
        };
        // Too many values, or few values making the query longer than the WIQL limit.
        for vs in [values(MAX_TEAM_AREAS + 1, 1), values(4, MAX_WIQL_CHARS / 4)] {
            let mut f = Fake::new(&[], |_| json!({ "value": [] }));
            f.team_fields = body(json!({ "field": { "referenceName": "F.Area" }, "values": vs }));
            f.team_iterations = body(json!({ "value": [] }));
            let snap = run(&f, &profile());
            assert_eq!(
                snap.warnings,
                vec![
                    "The default team has too many area paths to filter by; showing the whole \
                     project's work items."
                ]
            );
            assert!(f.wiql_text().ends_with("IN ('Big', 'O''Neil')"));
        }
        // At the bound, the condition is sent.
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        let vs = values(MAX_TEAM_AREAS, 1);
        f.team_fields = body(json!({ "field": { "referenceName": "F.Area" }, "values": vs }));
        f.team_iterations = body(json!({ "value": [] }));
        assert!(run(&f, &profile()).warnings.is_empty());
        assert!(f.wiql_text().contains("[F.Area] UNDER 'Atlas\\499'"));
    }

    #[test]
    fn refused_team_settings_fall_back_to_the_project() {
        // Refused (404): the default team is asked on the project route, then the project's
        // WIQL scope and iteration tree are used, with one warning each.
        let f = Fake::new(&[], |_| json!({ "value": [] }));
        let snap = run(&f, &profile());
        assert_eq!(snap.warnings.len(), 2, "{:?}", snap.warnings);
        assert!(snap.warnings[0].contains("area paths of the default team"));
        assert!(snap.warnings[1].contains("sprints of the default team"));
        assert!(f.wiql_text().ends_with("IN ('Big', 'O''Neil')"));
        let resources: Vec<(Scope, String)> = f.get_targets();
        assert_eq!(
            resources,
            vec![
                (Scope::Project, TEAM_FIELD_VALUES.to_string()),
                (Scope::Project, TEAM_ITERATIONS.to_string()),
                (
                    Scope::Project,
                    "wit/classificationnodes/Iterations".to_string()
                ),
            ]
        );

        // A team field that could step out of its brackets, or no area at all: also a
        // fallback, never query text.
        for fields in [
            json!({ "field": { "referenceName": "A] OR [B" }, "values": [{ "value": "x" }] }),
            json!({ "field": { "referenceName": "T.Area" }, "values": [] }),
            json!({ "values": [{ "value": "x" }] }),
        ] {
            let mut f = Fake::new(&[], |_| json!({ "value": [] }));
            f.team_fields = body(fields.clone());
            f.team_iterations = body(json!({ "value": [] }));
            let snap = run(&f, &profile());
            assert_eq!(snap.warnings.len(), 1, "{fields}: {:?}", snap.warnings);
            assert!(f.wiql_text().ends_with("IN ('Big', 'O''Neil')"), "{fields}");
            // A team without sprints has no columns; the project tree is not read.
            assert!(snap.iterations.is_empty());
            assert_eq!(f.get_targets().len(), 2);
        }

        // A network failure is not a refusal: the fetch fails.
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.team_fields = Err(AppError::new(ErrorCode::Network, "unreachable"));
        let err = try_run(&f, &target(), &profile()).unwrap_err();
        assert_eq!(err.code, ErrorCode::Network);
    }

    #[test]
    fn wiql_size_limit_becomes_query_too_large() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.wiql_error = Some(AppError::new(
            ErrorCode::Unexpected,
            "The server refused the request (HTTP 400): VS402337: The number of work items \
             returned exceeds the size limit of 20000.",
        ));
        let err = try_run(&f, &target(), &profile()).unwrap_err();
        assert_eq!(err.code, ErrorCode::QueryTooLarge);
        assert!(err.message.contains("20,000") && err.message.contains("WIQL filter"));

        // Other refusals are untouched.
        let other = AppError::new(
            ErrorCode::Unexpected,
            "The server refused the request (HTTP 400): VS403000: bad query",
        );
        assert_eq!(query_too_large(other.clone()), other);
        let server = AppError::new(ErrorCode::Server, "HTTP 400 VS402337");
        assert_eq!(query_too_large(server.clone()), server);
    }
}
