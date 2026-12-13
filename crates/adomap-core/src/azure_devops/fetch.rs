//! Fetch: WIQL built from the profile and the project overlay (level types and dependency
//! types, hidden types of both excluded, the overlay's area path and `wiql_filter` appended),
//! then `workitemsbatch` by 200 with relations, then iterations. Mapping to `WorkItem` uses
//! only the profile's field and link names.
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

use super::transport::{PostEndpoint, Scope, Transport};
use super::wire::WorkItem as WireItem;
use super::wire::{BatchRequest, ClassificationNode, List, WiqlRequest, WiqlResponse};

const BATCH_SIZE: usize = 200;
const ITERATION_DEPTH: &str = "10";

/// The items of `target`'s project that `profile` and `overlay` select, their links, and
/// the project's iterations.
pub async fn fetch_all<T: Transport>(
    transport: &T,
    target: &Target,
    profile: &Profile,
    overlay: &ProjectOverlay,
) -> Result<Snapshot, AppError> {
    let ids = query_ids(transport, profile, overlay).await?;
    let wire_items = fetch_batches(transport, &ids).await?;
    let (items, dependencies) = map_items(target, profile, overlay, &wire_items);
    // Items are the point of a refresh: missing iterations degrade the columns, not the fetch.
    let mut warnings = Vec::new();
    let iterations = fetch_iterations(transport).await.unwrap_or_else(|e| {
        warnings.push(format!("Iterations are unavailable: {}", e.message));
        Vec::new()
    });
    Ok(Snapshot {
        items,
        dependencies,
        iterations,
        warnings,
    })
}

fn server_error(what: &str, e: serde_json::Error) -> AppError {
    AppError::new(
        ErrorCode::Server,
        format!("Unexpected {what} response from the server: {e}"),
    )
}

fn wiql_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "''"))
}

/// `[name]` for a field reference name. A name holding a bracket could end the reference
/// and add query text, so it is refused.
fn wiql_field(name: &str) -> Result<String, AppError> {
    if name.is_empty() || name.contains(['[', ']']) {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            format!("The profile's field name \"{name}\" is not a valid field reference."),
        ));
    }
    Ok(format!("[{name}]"))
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

/// `Ok(None)` when the profile has no visible type (nothing to query).
fn build_wiql(profile: &Profile, overlay: &ProjectOverlay) -> Result<Option<String>, AppError> {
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
    let area = overlay.area_path.trim();
    if !area.is_empty() {
        let Some(field) = &f.area_path else {
            return Err(AppError::new(
                ErrorCode::InvalidInput,
                "The project has an area path, but the profile names no area path field. Set \
                 it in the profile editor.",
            ));
        };
        q.push_str(&format!(
            " AND {} UNDER {}",
            wiql_field(field)?,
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

async fn query_ids<T: Transport>(
    transport: &T,
    profile: &Profile,
    overlay: &ProjectOverlay,
) -> Result<Vec<u32>, AppError> {
    let Some(query) = build_wiql(profile, overlay)? else {
        return Ok(Vec::new());
    };
    let body = serde_json::to_value(WiqlRequest { query }).map_err(|e| server_error("WIQL", e))?;
    let bytes = transport
        .post(PostEndpoint::Wiql, &body)
        .await
        .map_err(query_too_large)?;
    let resp: WiqlResponse = serde_json::from_slice(&bytes).map_err(|e| server_error("WIQL", e))?;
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
    let mut out = Vec::with_capacity(ids.len());
    for chunk in ids.chunks(BATCH_SIZE) {
        let req = BatchRequest {
            ids: chunk.to_vec(),
            expand: "Relations".into(),
            error_policy: "Omit".into(),
        };
        let body = serde_json::to_value(req).map_err(|e| server_error("batch", e))?;
        let bytes = transport.post(PostEndpoint::WorkItemsBatch, &body).await?;
        // With `errorPolicy: Omit` the server may answer `null` for an id it cannot return.
        let list: List<Option<WireItem>> =
            serde_json::from_slice(&bytes).map_err(|e| server_error("batch", e))?;
        out.extend(list.value.into_iter().flatten());
    }
    Ok(out)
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
    let root: ClassificationNode =
        serde_json::from_slice(&bytes).map_err(|e| server_error("iterations", e))?;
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
    out.push(Iteration {
        path: path.clone(),
        name: node.name.clone(),
        start: node.attributes.as_ref().and_then(|a| a.start_date.clone()),
        finish: node.attributes.as_ref().and_then(|a| a.finish_date.clone()),
    });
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
    use crate::domain::profile::{
        DependencyLink, FieldMap, Level, LinkMap, ProfileOrigin, StateDef, TypeDef, PROFILE_FORMAT,
    };

    type GetCall = (String, Vec<(String, String)>);
    type BatchFn = Box<dyn Fn(&[u32]) -> Value + Send + Sync>;

    struct Fake {
        wiql: Vec<u8>,
        wiql_error: Option<AppError>,
        batches: BatchFn,
        iterations: Vec<u8>,
        posts: Mutex<Vec<(PostEndpoint, Value)>>,
        gets: Mutex<Vec<GetCall>>,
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
                posts: Mutex::new(vec![]),
                gets: Mutex::new(vec![]),
            }
        }
    }

    impl Transport for Fake {
        async fn get(
            &self,
            scope: &Scope,
            resource: &str,
            query: &[(&str, &str)],
        ) -> Result<Vec<u8>, AppError> {
            assert_eq!(*scope, Scope::Project);
            self.gets.lock().unwrap().push((
                resource.to_string(),
                query
                    .iter()
                    .map(|(a, b)| (a.to_string(), b.to_string()))
                    .collect(),
            ));
            Ok(self.iterations.clone())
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

    fn profile() -> Profile {
        Profile {
            format: PROFILE_FORMAT,
            id: String::new(),
            name: "Test".into(),
            origin: ProfileOrigin::Edited,
            process_template_id: String::new(),
            levels: vec![
                Level {
                    name: "Top".into(),
                    types: vec!["Big".into(), "Secret".into()],
                },
                Level {
                    name: "Mid".into(),
                    types: vec!["O'Neil".into()],
                },
            ],
            types: vec![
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
            ],
            hidden_types: vec!["Secret".into()],
            hidden_states: vec!["Gone".into()],
            links: LinkMap {
                parent: "Rel.Parent".into(),
                dependencies: vec![DependencyLink {
                    forward: "Rel.Succ".into(),
                    reverse: "Rel.Pred".into(),
                }],
            },
            fields: FieldMap {
                id: "F.Id".into(),
                project: "F.Project".into(),
                title: "F.Title".into(),
                item_type: "F.Type".into(),
                state: "F.State".into(),
                iteration: "F.Iter".into(),
                tags: "F.Tags".into(),
                assignee: "F.Who".into(),
                priority: Some("F.Prio".into()),
                points: Some("F.Pts".into()),
                blocked_reason: Some("F.Why".into()),
                external_owner: Some("F.Owner".into()),
                changed_date: Some("F.Changed".into()),
                state_change_date: Some("F.StateChanged".into()),
                closed_date: Some("F.Closed".into()),
                target_date: Some("F.Target".into()),
                backlog_rank: None,
                area_path: Some("F.Area".into()),
            },
            blocked_states: vec![],
            dependency_types: vec![],
        }
    }

    fn target() -> Target {
        Target {
            connection: serde_json::from_value(json!({
                "server_url": "https://devops.example.com/tfs",
                "collection": "My Coll"
            }))
            .unwrap(),
            project: "Atlas & Co".into(),
            team: String::new(),
        }
    }

    fn rel(rel: &str, id: u32) -> Value {
        json!({ "rel": rel, "url": format!("https://devops.example.com/_apis/wit/workItems/{id}") })
    }

    fn run(f: &Fake, p: &Profile) -> Snapshot {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(fetch_all(f, &target(), p, &ProjectOverlay::default()))
            .unwrap()
    }

    #[test]
    fn wiql_text_from_profile_and_overlay() {
        let mut p = profile();
        let mut o = ProjectOverlay::default();
        assert_eq!(
            build_wiql(&p, &o).unwrap().unwrap(),
            "SELECT [F.Id] FROM WorkItems WHERE [F.Project] = @project AND [F.Type] IN ('Big', 'O''Neil')"
        );
        o.wiql_filter = " [F.Tags] CONTAINS 'x' ".into();
        o.area_path = r"Atlas\O'Neil".into();
        assert!(build_wiql(&p, &o).unwrap().unwrap().ends_with(
            r"IN ('Big', 'O''Neil') AND [F.Area] UNDER 'Atlas\O''Neil' AND ([F.Tags] CONTAINS 'x')"
        ));
        p.fields.area_path = None;
        assert_eq!(
            build_wiql(&p, &o).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        o.area_path.clear();
        // Parentheses and quotes inside string literals are fine.
        o.wiql_filter = "([F.Title] CONTAINS ')' OR [F.Title] = 'it''s (\"x')".into();
        assert!(build_wiql(&p, &o).is_ok());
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
            let err = build_wiql(&p, &o).unwrap_err();
            assert_eq!(err.code, ErrorCode::InvalidInput, "{bad}");
        }
        o.wiql_filter.clear();
        p.fields.project = "F.Project] = 1 OR [F.Id".into();
        assert_eq!(
            build_wiql(&p, &o).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        p.fields.project = "F.Project".into();
        // Hidden in the profile or in the overlay: both are left out.
        p.hidden_types = vec!["Big".into(), "Secret".into()];
        o.hidden_types = vec!["O'Neil".into()];
        assert!(build_wiql(&p, &o).unwrap().is_none());
    }

    #[test]
    fn wiql_includes_dependency_types_outside_levels() {
        let mut p = profile();
        // "Vendor" is in no level; "Big" repeats a level type; "Secret" is hidden.
        p.dependency_types = vec!["Vendor".into(), "Big".into(), "Secret".into()];
        assert!(build_wiql(&p, &ProjectOverlay::default())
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
        let gets = f.gets.lock().unwrap();
        assert_eq!(gets[0].0, "wit/classificationnodes/Iterations");
        assert_eq!(gets[0].1, vec![("$depth".to_string(), "10".to_string())]);
        // The WIQL returned no ids, so there is no batch call.
        assert_eq!(f.posts.lock().unwrap().len(), 1);
    }

    #[test]
    fn wiql_size_limit_becomes_query_too_large() {
        let mut f = Fake::new(&[], |_| json!({ "value": [] }));
        f.wiql_error = Some(AppError::new(
            ErrorCode::Unexpected,
            "The server refused the request (HTTP 400): VS402337: The number of work items \
             returned exceeds the size limit of 20000.",
        ));
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let err = rt
            .block_on(fetch_all(
                &f,
                &target(),
                &profile(),
                &ProjectOverlay::default(),
            ))
            .unwrap_err();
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
