//! The HTTP side of the mock: routing, authentication, version checks and response shapes.
//!
//! All shapes follow Microsoft's REST reference as remembered; none is verified against a real
//! Azure DevOps Server 25H2. Points that are guesses are marked `UNVERIFIED`.
use std::collections::{BTreeMap, BTreeSet};
use std::net::{SocketAddr, TcpListener};
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::http::{header, Method, Request, Response, StatusCode};
use axum::Router;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::{tls, MockServer, Options, Recorded};

// ---- Scenario (own reading of tools/scenario/README.md; independent of the app) -------------

#[derive(Debug, Deserialize)]
struct Scenario {
    collection: String,
    project: String,
    team: String,
    process: Process,
    #[serde(default)]
    iterations: Vec<Iteration>,
    items: Vec<Item>,
    #[serde(default)]
    dependencies: Vec<Dependency>,
}

#[derive(Debug, Deserialize)]
struct Process {
    types: Vec<TypeDef>,
    backlogs: Backlogs,
    fields: Vec<FieldDef>,
    #[serde(rename = "linkTypes")]
    link_types: Vec<LinkType>,
}

#[derive(Debug, Deserialize)]
struct TypeDef {
    name: String,
    #[serde(rename = "referenceName")]
    reference_name: String,
    color: String,
    states: Vec<StateDef>,
}

#[derive(Debug, Deserialize)]
struct StateDef {
    name: String,
    category: String,
    color: String,
}

#[derive(Debug, Deserialize)]
struct Backlogs {
    portfolio: Vec<Backlog>,
    requirement: Backlog,
    task: Backlog,
}

#[derive(Debug, Deserialize)]
struct Backlog {
    name: String,
    rank: i64,
    types: Vec<String>,
    category: String,
}

#[derive(Debug, Deserialize)]
struct FieldDef {
    #[serde(rename = "referenceName")]
    reference_name: String,
    name: String,
    #[serde(rename = "type")]
    kind: String,
}

#[derive(Debug, Deserialize)]
struct LinkType {
    #[serde(rename = "referenceName")]
    reference_name: String,
    name: String,
    topology: String,
    reverse: String,
}

#[derive(Debug, Deserialize)]
struct Iteration {
    path: String,
    start: Option<String>,
    finish: Option<String>,
}

#[derive(Debug, Deserialize)]
struct Item {
    key: String,
    #[serde(rename = "type")]
    kind: String,
    title: String,
    state: String,
    #[serde(default)]
    parent: Option<String>,
    iteration: String,
    #[serde(default)]
    tags: Vec<String>,
    #[serde(default)]
    points: Option<f64>,
    #[serde(default)]
    priority: Option<i64>,
    #[serde(default)]
    assignee: Option<String>,
    #[serde(default, rename = "blockedReason")]
    blocked_reason: Option<String>,
    #[serde(default, rename = "externalOwner")]
    external_owner: Option<String>,
    #[serde(default, rename = "changedDate")]
    changed_date: Option<String>,
    #[serde(default, rename = "stateChangeDate")]
    state_change_date: Option<String>,
    #[serde(default, rename = "closedDate")]
    closed_date: Option<String>,
    #[serde(default, rename = "targetDate")]
    target_date: Option<String>,
    #[serde(default)]
    rank: Option<f64>,
}

#[derive(Debug, Deserialize)]
struct Dependency {
    predecessor: String,
    successor: String,
}

const STORY_POINTS: &str = "Microsoft.VSTS.Scheduling.StoryPoints";
const PRIORITY: &str = "Microsoft.VSTS.Common.Priority";
// Where the scenario's optional item values are stored (see tools/scenario/README.md).
const BLOCKED_REASON: &str = "Custom.BlockingReason";
const EXTERNAL_OWNER: &str = "Custom.ExternalOwner";
const CHANGED_DATE: &str = "System.ChangedDate";
const STATE_CHANGE_DATE: &str = "Microsoft.VSTS.Common.StateChangeDate";
const CLOSED_DATE: &str = "Microsoft.VSTS.Common.ClosedDate";
const TARGET_DATE: &str = "Microsoft.VSTS.Scheduling.TargetDate";
const STACK_RANK: &str = "Microsoft.VSTS.Common.StackRank";
const HIERARCHY_FWD: &str = "System.LinkTypes.Hierarchy-Forward";
const HIERARCHY_REV: &str = "System.LinkTypes.Hierarchy-Reverse";
const DEP_FWD: &str = "System.LinkTypes.Dependency-Forward";
const DEP_REV: &str = "System.LinkTypes.Dependency-Reverse";

/// Everything derived once at start.
struct Shared {
    sc: Scenario,
    options: Options,
    tls: bool,
    /// Item ID (index + 1) of the parent, per item index.
    parents: Vec<Option<u32>>,
    /// (predecessor id, successor id); empty with `without_dependencies`.
    deps: Vec<(u32, u32)>,
    log: Arc<Mutex<Vec<Recorded>>>,
}

pub async fn start(scenario: &str, options: Options, port: u16) -> MockServer {
    let sc: Scenario = serde_json::from_str(scenario).expect("invalid scenario JSON");
    let ids: BTreeMap<&str, u32> = sc
        .items
        .iter()
        .enumerate()
        .map(|(i, it)| (it.key.as_str(), i as u32 + 1))
        .collect();
    let parents = sc
        .items
        .iter()
        .map(|it| it.parent.as_deref().map(|p| ids[p]))
        .collect();
    let deps = if options.without_dependencies {
        Vec::new()
    } else {
        sc.dependencies
            .iter()
            .map(|d| (ids[d.predecessor.as_str()], ids[d.successor.as_str()]))
            .collect()
    };
    let log = Arc::new(Mutex::new(Vec::new()));
    let use_tls = options.tls;
    let shared = Arc::new(Shared {
        sc,
        options,
        tls: use_tls,
        parents,
        deps,
        log: log.clone(),
    });

    let app = Router::new().fallback(move |req: Request<Body>| {
        let shared = shared.clone();
        async move { handle(&shared, req).await }
    });

    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).expect("bind");
    listener.set_nonblocking(true).expect("nonblocking");
    let addr = listener.local_addr().expect("local addr");

    let (task, base_url, ca_pem) = if use_tls {
        let m = tls::generate();
        let config =
            axum_server::tls_rustls::RustlsConfig::from_pem(m.cert_pem.into(), m.key_pem.into())
                .await
                .expect("tls config");
        let server = axum_server::from_tcp_rustls(listener, config).expect("tls server");
        let task = tokio::spawn(async move {
            let _ = server.serve(app.into_make_service()).await;
        });
        (
            task,
            format!("https://127.0.0.1:{}", addr.port()),
            Some(m.ca_pem),
        )
    } else {
        let server = axum_server::from_tcp(listener).expect("server");
        let task = tokio::spawn(async move {
            let _ = server.serve(app.into_make_service()).await;
        });
        (task, format!("http://127.0.0.1:{}", addr.port()), None)
    };
    MockServer {
        base_url,
        ca_pem,
        log,
        task,
    }
}

// ---- Request handling -------------------------------------------------------------------------

fn respond(status: StatusCode, body: Value) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(body.to_string()))
        .unwrap()
}

/// UNVERIFIED: error body modelled on the usual `{ message, typeKey, errorCode }` envelope.
fn error(status: StatusCode, type_key: &str, message: &str) -> Response<Body> {
    respond(
        status,
        json!({ "$id": "1", "innerException": null, "message": message,
                "typeKey": type_key, "errorCode": 0, "eventId": 0 }),
    )
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = std::str::from_utf8(&b[i + 1..i + 3]).ok();
            if let Some(v) = hex.and_then(|h| u8::from_str_radix(h, 16).ok()) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(if b[i] == b'+' { b' ' } else { b[i] });
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

fn base64_decode(s: &str) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let (mut acc, mut bits) = (0u32, 0);
    for c in s.trim_end_matches('=').bytes() {
        let v = match c {
            b'A'..=b'Z' => c - b'A',
            b'a'..=b'z' => c - b'a' + 26,
            b'0'..=b'9' => c - b'0' + 52,
            b'+' => 62,
            b'/' => 63,
            _ => return None,
        } as u32;
        acc = (acc << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((acc >> bits) as u8);
            acc &= (1 << bits) - 1;
        }
    }
    Some(out)
}

fn authorized(req: &Request<Body>, pat: &str) -> bool {
    let Some(v) = req.headers().get(header::AUTHORIZATION) else {
        return false;
    };
    let Some(b64) = v.to_str().ok().and_then(|s| s.strip_prefix("Basic ")) else {
        return false;
    };
    let Some(raw) = base64_decode(b64.trim()) else {
        return false;
    };
    let text = String::from_utf8_lossy(&raw);
    // Any user name; the PAT is the password.
    text.split_once(':').is_some_and(|(_, p)| p == pat)
}

fn parse_version(v: &str) -> Option<(u32, u32)> {
    let core = v.split('-').next()?;
    let (major, minor) = core.split_once('.').unwrap_or((core, "0"));
    Some((major.parse().ok()?, minor.parse().ok()?))
}

async fn handle(sh: &Shared, req: Request<Body>) -> Response<Body> {
    let method = req.method().clone();
    let path_and_query = req
        .uri()
        .path_and_query()
        .map(|p| p.as_str().to_string())
        .unwrap_or_default();
    sh.log.lock().unwrap().push(Recorded {
        method: method.to_string(),
        path_and_query,
    });

    if let Some(pat) = &sh.options.pat {
        if !authorized(&req, pat) {
            let mut r = error(
                StatusCode::UNAUTHORIZED,
                "VssUnauthorizedException",
                "Authentication required.",
            );
            r.headers_mut().insert(
                header::WWW_AUTHENTICATE,
                "Basic realm=\"adomap-mock\"".parse().unwrap(),
            );
            return r;
        }
    }
    if method != Method::GET && method != Method::POST {
        return error(
            StatusCode::METHOD_NOT_ALLOWED,
            "MethodNotAllowed",
            "Only GET and POST are served.",
        );
    }

    let query: BTreeMap<String, String> = req
        .uri()
        .query()
        .unwrap_or("")
        .split('&')
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (k, v) = p.split_once('=').unwrap_or((p, ""));
            (percent_decode(k), percent_decode(v))
        })
        .collect();

    // UNVERIFIED: a missing api-version is rejected with 400 on most endpoints of the real server.
    let Some(requested) = query.get("api-version") else {
        return error(
            StatusCode::BAD_REQUEST,
            "VssInvalidApiResourceVersionException",
            "The api-version parameter is required.",
        );
    };
    let max = parse_version(&sh.options.max_api_version).unwrap_or((7, 1));
    match parse_version(requested) {
        Some(v) if v <= max => {}
        _ => {
            // Modelled on the error Azure DevOps returns for a version above its maximum, as
            // publicly reported (400, `VssVersionOutOfRangeException`). UNVERIFIED on 25H2.
            return error(
                StatusCode::BAD_REQUEST,
                "VssVersionOutOfRangeException",
                &format!(
                    "The requested REST API version of {requested} is out of range for this server. The latest REST API version this server supports is {}.",
                    sh.options.max_api_version
                ),
            );
        }
    }

    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("127.0.0.1")
        .to_string();
    let segs: Vec<String> = req
        .uri()
        .path()
        .split('/')
        .filter(|s| !s.is_empty())
        .map(percent_decode)
        .collect();
    let body = match to_bytes(req.into_body(), 4 * 1024 * 1024).await {
        Ok(b) => b,
        Err(_) => return error(StatusCode::BAD_REQUEST, "BadRequest", "Unreadable body."),
    };
    route(sh, &method, &segs, &query, &body, &host)
}

fn not_found() -> Response<Body> {
    error(StatusCode::NOT_FOUND, "NotFound", "Resource not found.")
}

fn route(
    sh: &Shared,
    method: &Method,
    segs: &[String],
    query: &BTreeMap<String, String>,
    body: &[u8],
    host: &str,
) -> Response<Body> {
    let sc = &sh.sc;
    let Some(apis) = segs.iter().position(|s| s == "_apis") else {
        return not_found();
    };
    let prefix = &segs[..apis];
    let res: Vec<&str> = segs[apis + 1..].iter().map(String::as_str).collect();
    if prefix.is_empty() || prefix.len() > 3 || !prefix[0].eq_ignore_ascii_case(&sc.collection) {
        return not_found();
    }
    if prefix.len() >= 2 && !prefix[1].eq_ignore_ascii_case(&sc.project) {
        return not_found();
    }
    if prefix.len() == 3 && !prefix[2].eq_ignore_ascii_case(&sc.team) {
        return not_found();
    }
    let is_post = *method == Method::POST;
    let list = |v: Vec<Value>| respond(StatusCode::OK, json!({ "count": v.len(), "value": v }));

    match (res.as_slice(), is_post) {
        // Collection-level project resources.
        (["projects", p], false) if prefix.len() == 1 && p.eq_ignore_ascii_case(&sc.project) => {
            respond(
                StatusCode::OK,
                json!({
                    "id": GUID_PROJECT, "name": sc.project, "state": "wellFormed",
                    "defaultTeam": { "id": GUID_TEAM, "name": sc.team },
                }),
            )
        }
        (["projects", p, "teams"], false)
            if prefix.len() == 1 && p.eq_ignore_ascii_case(&sc.project) =>
        {
            list(vec![json!({ "id": GUID_TEAM, "name": sc.team })])
        }
        (["wit", "workitemtypes"], false) => list(
            sc.process
                .types
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name, "referenceName": t.reference_name, "color": t.color,
                        "isDisabled": false, "states": states_json(t),
                    })
                })
                .collect(),
        ),
        (["wit", "workitemtypes", name, "states"], false) => {
            match sc.process.types.iter().find(|t| t.name.eq_ignore_ascii_case(name)) {
                Some(t) => list(states_json(t)),
                None => not_found(),
            }
        }
        (["wit", "workitemtypecategories"], false) => {
            let b = &sc.process.backlogs;
            let all = b.portfolio.iter().chain([&b.requirement, &b.task]);
            list(
                all.map(|l| {
                    json!({
                        "name": l.name, "referenceName": l.category,
                        "defaultWorkItemType": { "name": l.types[0] },
                        "workItemTypes": names(&l.types),
                    })
                })
                .collect(),
            )
        }
        (["work", "backlogconfiguration"], false) if prefix.len() >= 2 => {
            respond(StatusCode::OK, backlog_config(sc))
        }
        (["wit", "workitemrelationtypes"], false) => list(
            sc.process
                .link_types
                .iter()
                .map(|l| {
                    // UNVERIFIED: `isForward` of symmetric links such as Related.
                    let is_forward = !l.reference_name.ends_with("-Reverse");
                    json!({
                        "name": l.name, "referenceName": l.reference_name,
                        "attributes": {
                            "usage": "workItemLink", "topology": l.topology, "enabled": true,
                            "isForward": is_forward,
                            "oppositeEndReferenceName": l.reverse,
                        },
                    })
                })
                .collect(),
        ),
        (["wit", "classificationnodes", "Iterations"], false) => {
            let depth = query
                .get("$depth")
                .and_then(|d| d.parse::<u32>().ok())
                .unwrap_or(0);
            respond(StatusCode::OK, iteration_tree(sc, depth))
        }
        (["wit", "fields"], false) => list(
            sc.process
                .fields
                .iter()
                .map(|f| json!({ "name": f.name, "referenceName": f.reference_name, "type": f.kind }))
                .collect(),
        ),
        (["wit", "wiql"], true) if prefix.len() >= 2 => wiql(sh, body),
        (["wit", "workitemsbatch"], true) if prefix.len() >= 2 => batch(sh, body, host),
        // A known resource used with the wrong method.
        (["wit", "wiql" | "workitemsbatch"], false) => error(
            StatusCode::METHOD_NOT_ALLOWED,
            "MethodNotAllowed",
            "This resource only accepts POST.",
        ),
        (_, true) => error(
            StatusCode::METHOD_NOT_ALLOWED,
            "MethodNotAllowed",
            "POST is only accepted on wiql and workitemsbatch.",
        ),
        _ => not_found(),
    }
}

// Synthetic fixed identifiers.
const GUID_PROJECT: &str = "00000000-0000-4000-8000-000000000001";
const GUID_TEAM: &str = "00000000-0000-4000-8000-000000000002";

fn names(types: &[String]) -> Vec<Value> {
    types.iter().map(|t| json!({ "name": t })).collect()
}

fn states_json(t: &TypeDef) -> Vec<Value> {
    t.states
        .iter()
        .map(|s| json!({ "name": s.name, "color": s.color, "category": s.category }))
        .collect()
}

fn backlog_config(sc: &Scenario) -> Value {
    let level = |l: &Backlog| {
        json!({
            "id": l.category, "name": l.name, "rank": l.rank,
            "workItemTypes": names(&l.types),
            "defaultWorkItemType": { "name": l.types[0] },
            "isHidden": false,
        })
    };
    let b = &sc.process.backlogs;
    let mapped: Vec<Value> = sc
        .process
        .types
        .iter()
        .map(|t| {
            let states: Map<String, Value> = t
                .states
                .iter()
                .map(|s| (s.name.clone(), json!(s.category)))
                .collect();
            json!({ "workItemTypeName": t.name, "states": states })
        })
        .collect();
    // UNVERIFIED: the "Effort" and "Order" role keys. Order is Stack Rank, as in Agile.
    json!({
        "portfolioBacklogs": b.portfolio.iter().map(level).collect::<Vec<_>>(),
        "requirementBacklog": level(&b.requirement),
        "taskBacklog": level(&b.task),
        "workItemTypeMappedStates": mapped,
        "backlogFields": { "typeFields": {
            "Effort": STORY_POINTS,
            "Order": STACK_RANK,
        } },
    })
}

struct Node {
    name: String,
    path: String,
    start: Option<String>,
    finish: Option<String>,
    children: Vec<Node>,
}

fn iteration_tree(sc: &Scenario, depth: u32) -> Value {
    let mut root = Node {
        name: sc.project.clone(),
        path: format!("\\{}\\Iteration", sc.project),
        start: None,
        finish: None,
        children: Vec::new(),
    };
    for it in &sc.iterations {
        // Scenario paths start at the project root: `Atlas\Sprint 1`.
        let parts: Vec<&str> = it.path.split('\\').skip(1).collect();
        let mut cur = &mut root;
        for (i, part) in parts.iter().enumerate() {
            let pos = match cur.children.iter().position(|c| c.name == *part) {
                Some(p) => p,
                None => {
                    cur.children.push(Node {
                        name: part.to_string(),
                        path: format!("{}\\{}", cur.path, part),
                        start: None,
                        finish: None,
                        children: Vec::new(),
                    });
                    cur.children.len() - 1
                }
            };
            cur = &mut cur.children[pos];
            if i == parts.len() - 1 {
                cur.start = it.start.clone();
                cur.finish = it.finish.clone();
            }
        }
    }
    fn render(n: &Node, level: u32, depth: u32) -> Value {
        let mut v = json!({
            "name": n.name, "path": n.path, "structureType": "iteration",
            "hasChildren": !n.children.is_empty(),
        });
        if n.start.is_some() || n.finish.is_some() {
            v["attributes"] = json!({ "startDate": n.start, "finishDate": n.finish });
        }
        if level < depth && !n.children.is_empty() {
            v["children"] = n
                .children
                .iter()
                .map(|c| render(c, level + 1, depth))
                .collect();
        }
        v
    }
    render(&root, 0, depth)
}

// ---- WIQL -------------------------------------------------------------------------------------

/// The types of a `[System.WorkItemType] IN ('A', 'B')` clause, if the query has one.
fn type_filter(query: &str) -> Option<BTreeSet<String>> {
    let lower = query.to_ascii_lowercase();
    let at = lower.find("[system.workitemtype] in")?;
    let open = at + lower[at..].find('(')?;
    let close = open + lower[open..].find(')')?;
    Some(
        query[open + 1..close]
            .split(',')
            .map(|t| t.trim().trim_matches('\'').trim_matches('"').to_string())
            .filter(|t| !t.is_empty())
            .collect(),
    )
}

fn wiql(sh: &Shared, body: &[u8]) -> Response<Body> {
    let Some(query) = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.get("query").and_then(Value::as_str).map(str::to_string))
    else {
        return error(StatusCode::BAD_REQUEST, "BadRequest", "Missing query.");
    };
    let filter = type_filter(&query);
    let in_set = |idx: usize| {
        filter
            .as_ref()
            .is_none_or(|f| f.contains(&sh.sc.items[idx].kind))
    };
    let selected: Vec<usize> = (0..sh.sc.items.len()).filter(|i| in_set(*i)).collect();
    let id = |i: usize| i as u32 + 1;
    let lower = query.to_ascii_lowercase();
    let columns = json!([{ "referenceName": "System.Id", "name": "ID" }]);

    if !lower.contains("from workitemlinks") {
        let rows: Vec<Value> = selected.iter().map(|i| json!({ "id": id(*i) })).collect();
        return respond(
            StatusCode::OK,
            json!({ "queryType": "flat", "queryResultType": "workItem", "columns": columns,
                    "workItems": rows }),
        );
    }

    let ids: BTreeSet<u32> = selected.iter().map(|i| id(*i)).collect();
    let mut rels = Vec::new();
    // `[System.Links.LinkType] = '...-Reverse'` returns the other end of each pair as `source`.
    let reverse = lower.contains("-reverse'");
    if lower.contains("dependency") {
        for (pred, succ) in &sh.deps {
            if ids.contains(pred) && ids.contains(succ) {
                rels.push(if reverse {
                    json!({ "rel": DEP_REV, "source": { "id": succ }, "target": { "id": pred } })
                } else {
                    json!({ "rel": DEP_FWD, "source": { "id": pred }, "target": { "id": succ } })
                });
            }
        }
    } else {
        // Hierarchy. Root rows (no source, no rel) come first, as the server returns them.
        for i in &selected {
            if !sh.parents[*i].is_some_and(|p| ids.contains(&p)) {
                rels.push(json!({ "rel": null, "source": null, "target": { "id": id(*i) } }));
            }
        }
        for i in &selected {
            if let Some(p) = sh.parents[*i].filter(|p| ids.contains(p)) {
                let c = id(*i);
                rels.push(if reverse {
                    json!({ "rel": HIERARCHY_REV, "source": { "id": c }, "target": { "id": p } })
                } else {
                    json!({ "rel": HIERARCHY_FWD, "source": { "id": p }, "target": { "id": c } })
                });
            }
        }
    }
    respond(
        StatusCode::OK,
        json!({ "queryType": "tree", "queryResultType": "workItemLink", "columns": columns,
                "workItemRelations": rels }),
    )
}

// ---- Work item batch --------------------------------------------------------------------------

fn batch(sh: &Shared, body: &[u8], host: &str) -> Response<Body> {
    let Ok(req) = serde_json::from_slice::<Value>(body) else {
        return error(StatusCode::BAD_REQUEST, "BadRequest", "Invalid JSON body.");
    };
    let Some(ids) = req.get("ids").and_then(Value::as_array) else {
        return error(StatusCode::BAD_REQUEST, "BadRequest", "Missing ids.");
    };
    if ids.len() > 200 {
        // UNVERIFIED: status and wording of the over-limit error.
        return error(
            StatusCode::BAD_REQUEST,
            "VssServiceException",
            "The maximum number of work item IDs per request is 200.",
        );
    }
    let relations = matches!(
        req.get("$expand").and_then(Value::as_str),
        Some(e) if e.eq_ignore_ascii_case("relations") || e.eq_ignore_ascii_case("all")
    );
    // `fields` limits the returned fields to exactly those.
    let wanted: Option<BTreeSet<String>> = req.get("fields").and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(|v| v.as_str().map(str::to_ascii_lowercase))
            .collect()
    });
    let scheme = if sh.tls { "https" } else { "http" };
    let url_of = |id: u32| {
        format!(
            "{scheme}://{host}/{}/_apis/wit/workItems/{id}",
            sh.sc.collection
        )
    };

    let mut out = Vec::new();
    for raw in ids {
        let Some(id) = raw
            .as_u64()
            .filter(|i| *i >= 1 && *i <= sh.sc.items.len() as u64)
        else {
            continue; // errorPolicy Omit: unknown IDs are skipped.
        };
        let id = id as u32;
        let idx = id as usize - 1;
        let it = &sh.sc.items[idx];
        let mut f = Map::new();
        f.insert("System.Id".into(), json!(id));
        f.insert("System.TeamProject".into(), json!(sh.sc.project));
        f.insert("System.Title".into(), json!(it.title));
        f.insert("System.WorkItemType".into(), json!(it.kind));
        f.insert("System.State".into(), json!(it.state));
        f.insert("System.IterationPath".into(), json!(it.iteration));
        if !it.tags.is_empty() {
            f.insert("System.Tags".into(), json!(it.tags.join("; ")));
        }
        if let Some(a) = &it.assignee {
            // Identity fields come back as objects (UNVERIFIED for 25H2; older versions use a string).
            f.insert(
                "System.AssignedTo".into(),
                json!({ "displayName": a, "uniqueName": format!("{}@example.com", a.to_lowercase().replace(' ', ".")) }),
            );
        }
        if let Some(p) = it.priority {
            f.insert(PRIORITY.into(), json!(p));
        }
        if let Some(p) = it.points {
            f.insert(STORY_POINTS.into(), json!(p));
        }
        // Absent values are left out, as the server leaves out empty fields.
        for (name, value) in [
            (BLOCKED_REASON, &it.blocked_reason),
            (EXTERNAL_OWNER, &it.external_owner),
            (CHANGED_DATE, &it.changed_date),
            (STATE_CHANGE_DATE, &it.state_change_date),
            (CLOSED_DATE, &it.closed_date),
            (TARGET_DATE, &it.target_date),
        ] {
            if let Some(v) = value {
                f.insert(name.into(), json!(v));
            }
        }
        if let Some(r) = it.rank {
            f.insert(STACK_RANK.into(), json!(r));
        }
        if let Some(w) = &wanted {
            f.retain(|k, _| w.contains(&k.to_ascii_lowercase()));
        }
        let mut w = json!({ "id": id, "rev": 1, "fields": f, "url": url_of(id) });
        if relations {
            let mut rels = Vec::new();
            let rel = |kind: &str, target: u32| json!({ "rel": kind, "url": url_of(target), "attributes": { "name": kind } });
            if let Some(p) = sh.parents[idx] {
                rels.push(rel(HIERARCHY_REV, p));
            }
            for (pred, succ) in &sh.deps {
                if *pred == id {
                    rels.push(rel(DEP_FWD, *succ));
                }
                if *succ == id {
                    rels.push(rel(DEP_REV, *pred));
                }
            }
            if !rels.is_empty() {
                w["relations"] = Value::Array(rels);
            }
        }
        out.push(w);
    }
    respond(StatusCode::OK, json!({ "count": out.len(), "value": out }))
}
