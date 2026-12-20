//! The HTTP side of the mock: routing, authentication, version checks and response shapes.
//!
//! Shapes follow Microsoft's REST reference. Authentication, `api-version` handling, relation
//! types, backlog levels and identity fields were checked against an Azure DevOps Server 25H2
//! test VM (issue #15); points still unchecked are marked `UNVERIFIED`.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::http::{header, Method, Request, Response, StatusCode};
use axum::Router;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::util::base64_decode;
use crate::{MockServer, Options, Recorded};

// ---- Scenario (own reading of tools/scenario/README.md; independent of the app) -------------

#[derive(Debug, Deserialize)]
struct Scenario {
    collection: String,
    project: String,
    team: String,
    process: Process,
    /// Projects without work items, for the project list. Optional.
    #[serde(default, rename = "otherProjects")]
    other_projects: Vec<OtherProject>,
    /// Processes of `other_projects` besides `process`. Optional.
    #[serde(default, rename = "otherProcesses")]
    other_processes: Vec<OtherProcess>,
    #[serde(default)]
    iterations: Vec<Iteration>,
    /// Team settings of the project's teams. Optional: see `Scenario::team_settings`.
    #[serde(default)]
    teams: Vec<TeamSettings>,
    items: Vec<Item>,
    #[serde(default)]
    dependencies: Vec<Dependency>,
    /// The edit history, in date order (see "History" in tools/scenario/README.md). Optional.
    #[serde(default)]
    revisions: Vec<Revision>,
}

/// One revision: the values it set (`state`, `points`, `iteration`, `parent`, `blockedReason`,
/// `assignee`; `null` clears one).
#[derive(Debug, Deserialize)]
struct Revision {
    item: String,
    date: String,
    #[serde(flatten)]
    values: Map<String, Value>,
}

#[derive(Debug, Deserialize)]
struct OtherProject {
    name: String,
    team: String,
    /// `process.name` or the name of one of `otherProcesses`.
    process: String,
    /// Teams besides the default one.
    #[serde(default, rename = "otherTeams")]
    other_teams: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct OtherProcess {
    name: String,
    id: String,
}

#[derive(Debug, Deserialize)]
struct Process {
    name: String,
    /// Process template type id the mock serves (the VM server assigns its own). Optional.
    #[serde(default)]
    id: String,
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
    /// Default type; absent: the first of `types`.
    #[serde(default)]
    default: Option<String>,
}

impl Backlog {
    fn default_type(&self) -> &str {
        self.default.as_deref().unwrap_or(&self.types[0])
    }
}

#[derive(Debug, Deserialize)]
struct FieldDef {
    #[serde(rename = "referenceName")]
    reference_name: String,
    name: String,
    #[serde(rename = "type")]
    kind: String,
    /// The type names that have the field; `None`: every type.
    #[serde(default)]
    types: Option<Vec<String>>,
}

impl FieldDef {
    fn on(&self, type_name: &str) -> bool {
        self.types
            .as_ref()
            .is_none_or(|ts| ts.iter().any(|t| t == type_name))
    }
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
struct TeamSettings {
    name: String,
    /// Iteration paths, in the order served.
    iterations: Vec<String>,
    areas: Vec<TeamArea>,
    /// Day names served as `workingDays`. Absent: none served (the app then has no calendar).
    #[serde(default, rename = "workingDays")]
    working_days: Option<Vec<String>>,
    /// Team days off, served by `teamdaysoff` for their iteration.
    #[serde(default, rename = "daysOff")]
    days_off: Vec<DayOff>,
}

#[derive(Debug, Deserialize)]
struct DayOff {
    iteration: String,
    /// `YYYY-MM-DD`, both ends included.
    start: String,
    end: String,
}

#[derive(Debug, Clone, Deserialize)]
struct TeamArea {
    path: String,
    #[serde(rename = "includeChildren")]
    include_children: bool,
}

impl Scenario {
    /// (iteration paths, areas) of a team of the project, by name (any case). A team the
    /// scenario gives no settings has every iteration and the project root with its children.
    fn team_settings(&self, name: &str) -> (Vec<&str>, Vec<TeamArea>) {
        match self
            .teams
            .iter()
            .find(|t| t.name.eq_ignore_ascii_case(name))
        {
            Some(t) => (
                t.iterations.iter().map(String::as_str).collect(),
                t.areas.clone(),
            ),
            None => (
                self.iterations.iter().map(|i| i.path.as_str()).collect(),
                vec![TeamArea {
                    path: self.project.clone(),
                    include_children: true,
                }],
            ),
        }
    }

    /// An item's area path: its `area`, else the project root.
    fn area_of<'a>(&'a self, it: &'a Item) -> &'a str {
        it.area.as_deref().unwrap_or(&self.project)
    }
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
    area: Option<String>,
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
    /// `Yes` or `No`, served in `BLOCKED_FLAG`.
    #[serde(default)]
    blocked: Option<String>,
    #[serde(default, rename = "externalOwner")]
    external_owner: Option<String>,
    #[serde(default, rename = "changedDate")]
    changed_date: Option<String>,
    #[serde(default, rename = "stateChangeDate")]
    state_change_date: Option<String>,
    #[serde(default, rename = "activatedDate")]
    activated_date: Option<String>,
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
    /// When the link was made; absent: as soon as both items exist.
    #[serde(default)]
    added: Option<String>,
}

const AREA_PATH: &str = "System.AreaPath";
const ITERATION_PATH: &str = "System.IterationPath";
const STORY_POINTS: &str = "Microsoft.VSTS.Scheduling.StoryPoints";
const PRIORITY: &str = "Microsoft.VSTS.Common.Priority";
// Where the scenario's optional item values are stored (see tools/scenario/README.md).
const BLOCKED_REASON: &str = "Custom.BlockingReason";
const EXTERNAL_OWNER: &str = "Custom.ExternalOwner";
const BLOCKED_FLAG: &str = "Microsoft.VSTS.CMMI.Blocked";
const CHANGED_DATE: &str = "System.ChangedDate";
const STATE_CHANGE_DATE: &str = "Microsoft.VSTS.Common.StateChangeDate";
const ACTIVATED_DATE: &str = "Microsoft.VSTS.Common.ActivatedDate";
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
    /// (predecessor id, successor id, `added` in Unix seconds); empty with
    /// `without_dependencies`.
    deps: Vec<(u32, u32, Option<i64>)>,
    /// Item ID by scenario key.
    ids: BTreeMap<String, u32>,
    /// Per item index: indices into `sc.revisions`, in date order.
    revisions: Vec<Vec<usize>>,
    /// Every project of the collection, the scenario's first.
    projects: Vec<MockProject>,
    log: Arc<Mutex<Vec<Recorded>>>,
    /// Requests answered with a 429 so far (`Options::throttle_first`).
    throttled: std::sync::atomic::AtomicUsize,
}

/// A project of the collection as the mock serves it.
struct MockProject {
    id: String,
    name: String,
    process_id: String,
    process_name: String,
    /// (id, name); the first is the default team.
    teams: Vec<(String, String)>,
}

/// The scenario's project first (fixed GUIDs), then `otherProjects` with synthetic GUIDs.
/// Panics on a project naming an unknown process (test tool).
fn projects(sc: &Scenario) -> Vec<MockProject> {
    let mut out = vec![MockProject {
        id: GUID_PROJECT.into(),
        name: sc.project.clone(),
        process_id: sc.process.id.clone(),
        process_name: sc.process.name.clone(),
        teams: scenario_teams(sc),
    }];
    for (i, p) in sc.other_projects.iter().enumerate() {
        let (process_id, process_name) = if p.process == sc.process.name {
            (sc.process.id.clone(), sc.process.name.clone())
        } else {
            let o = sc
                .other_processes
                .iter()
                .find(|o| o.name == p.process)
                .expect("otherProjects names an unknown process");
            (o.id.clone(), o.name.clone())
        };
        let n = i + 1;
        let mut teams = vec![(synthetic_guid(2, n, 0), p.team.clone())];
        for (j, t) in p.other_teams.iter().enumerate() {
            teams.push((synthetic_guid(2, n, j + 1), t.clone()));
        }
        out.push(MockProject {
            id: synthetic_guid(1, n, 0),
            name: p.name.clone(),
            process_id,
            process_name,
            teams,
        });
    }
    out
}

/// The scenario project's teams: `team` (fixed GUID), then the other teams of `teams`.
fn scenario_teams(sc: &Scenario) -> Vec<(String, String)> {
    let others = sc.teams.iter().filter(|t| t.name != sc.team);
    let mut out = vec![(GUID_TEAM.to_string(), sc.team.clone())];
    for (j, t) in others.enumerate() {
        out.push((synthetic_guid(2, 0, j + 1), t.name.clone()));
    }
    out
}

/// `00000000-0000-4000-8000-0000000{kind}{n:02}{m:02}`: fixed, distinct and obviously fake.
fn synthetic_guid(kind: usize, n: usize, m: usize) -> String {
    format!("00000000-0000-4000-8000-0000000{kind}{n:02}{m:02}")
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

/// Moves every date of the scenario (item dates, iteration start and finish) by the same whole
/// number of days, so that the newest `changedDate` falls on `now` or less than a day before it.
/// Without any `changedDate` nothing moves. The scenario text itself stays as written.
fn shift_dates(sc: &mut Scenario, now: i64) {
    let Some(anchor) = sc
        .items
        .iter()
        .filter_map(|it| it.changed_date.as_deref().and_then(crate::util::iso_secs))
        .max()
    else {
        return;
    };
    let days = (now - anchor).div_euclid(86_400);
    let shift = |d: &mut Option<String>| {
        if let Some(s) = d.as_mut() {
            *s = crate::util::shift_iso(s, days);
        }
    };
    for it in &mut sc.items {
        for d in [
            &mut it.changed_date,
            &mut it.state_change_date,
            &mut it.activated_date,
            &mut it.closed_date,
            &mut it.target_date,
        ] {
            shift(d);
        }
    }
    for it in &mut sc.iterations {
        shift(&mut it.start);
        shift(&mut it.finish);
    }
    for r in &mut sc.revisions {
        r.date = crate::util::shift_iso(&r.date, days);
    }
    for d in &mut sc.dependencies {
        shift(&mut d.added);
    }
    for d in sc.teams.iter_mut().flat_map(|t| &mut t.days_off) {
        d.start = crate::util::shift_iso(&d.start, days);
        d.end = crate::util::shift_iso(&d.end, days);
    }
}

pub async fn start(scenario: &str, options: Options, port: u16) -> MockServer {
    let mut sc: Scenario = serde_json::from_str(scenario).expect("invalid scenario JSON");
    if !options.fixed_dates {
        shift_dates(&mut sc, now_secs());
    }
    let ids: BTreeMap<String, u32> = sc
        .items
        .iter()
        .enumerate()
        .map(|(i, it)| (it.key.clone(), i as u32 + 1))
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
            .map(|d| {
                let added = d.added.as_deref().and_then(crate::util::iso_secs);
                (ids[&d.predecessor], ids[&d.successor], added)
            })
            .collect()
    };
    let mut revisions = vec![Vec::new(); sc.items.len()];
    for (n, r) in sc.revisions.iter().enumerate() {
        revisions[ids[&r.item] as usize - 1].push(n);
    }
    for list in &mut revisions {
        list.sort_by_key(|n| crate::util::iso_secs(&sc.revisions[*n].date));
    }
    let log = Arc::new(Mutex::new(Vec::new()));
    let use_tls = options.tls;
    let projects = projects(&sc);
    let shared = Arc::new(Shared {
        sc,
        options,
        tls: use_tls,
        parents,
        deps,
        ids,
        revisions,
        projects,
        log: log.clone(),
        throttled: std::sync::atomic::AtomicUsize::new(0),
    });

    let app = Router::new().fallback(move |req: Request<Body>| {
        let shared = shared.clone();
        async move { handle(&shared, req).await }
    });

    let (task, base_url, ca_pem) = crate::util::serve(app, use_tls, port).await;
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

const BOM: &str = "\u{feff}";

/// A missing or wrong credential, as on the 25H2 VM: 401 with one challenge per scheme, and a
/// body that starts with a UTF-8 BOM: JSON when the client accepts it, else an HTML page.
fn unauthorized(sh: &Shared, req: &Request<Body>) -> Response<Body> {
    let wants_json = req
        .headers()
        .get(header::ACCEPT)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("application/json"));
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("127.0.0.1");
    let scheme = if sh.tls { "https" } else { "http" };
    let message =
        "TF400813: Resource not available for anonymous access. Client authentication required.";
    let (content_type, body) = if wants_json {
        let json = json!({
            "$id": "1", "innerException": null, "message": message,
            "typeName": "Microsoft.TeamFoundation.Framework.Server.UnauthorizedRequestException, Microsoft.TeamFoundation.Framework.Server",
            "typeKey": "UnauthorizedRequestException", "errorCode": 0, "eventId": 3000,
        });
        ("application/json", format!("{BOM}{json}"))
    } else {
        (
            "text/html",
            format!("{BOM}<!DOCTYPE html >\r\n<html>\r\n<head><title>Sign in</title></head>\r\n<body>{message}</body>\r\n</html>\r\n"),
        )
    };
    let mut builder = Response::builder()
        .status(StatusCode::UNAUTHORIZED)
        .header(header::CONTENT_TYPE, content_type);
    for challenge in [
        "Bearer".to_string(),
        format!("Basic realm=\"{scheme}://{host}/\""),
        "NTLM".to_string(),
    ] {
        builder = builder.header(header::WWW_AUTHENTICATE, challenge);
    }
    builder.body(Body::from(body)).unwrap()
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

/// `Authorization: Bearer <token>`, as the web extension sends the host's token.
fn bearer_authorized(req: &Request<Body>, token: &str) -> bool {
    req.headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .is_some_and(|t| t.trim() == token)
}

fn parse_version(v: &str) -> Option<(u32, u32)> {
    let core = v.split('-').next()?;
    let (major, minor) = core.split_once('.').unwrap_or((core, "0"));
    Some((major.parse().ok()?, minor.parse().ok()?))
}

/// The request's `Origin` if it is exactly the one `Options::cors_origin` lists; else `None`.
fn cors_origin<'a>(sh: &'a Shared, req: &Request<Body>) -> Option<&'a str> {
    let listed = sh.options.cors_origin.as_deref()?;
    let origin = req.headers().get(header::ORIGIN)?.to_str().ok()?;
    (origin == listed).then_some(listed)
}

fn with_cors(mut res: Response<Body>, origin: &str) -> Response<Body> {
    let h = res.headers_mut();
    h.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        origin.parse().expect("origin header"),
    );
    res
}

/// Answer to a CORS preflight from the listed origin. It needs no credentials, as in browsers.
fn preflight(origin: &str) -> Response<Body> {
    let res = Response::builder()
        .status(StatusCode::NO_CONTENT)
        .header(header::ACCESS_CONTROL_ALLOW_METHODS, "GET, POST")
        .header(
            header::ACCESS_CONTROL_ALLOW_HEADERS,
            "Authorization, Content-Type, Accept",
        )
        .header(header::ACCESS_CONTROL_MAX_AGE, "600")
        .body(Body::empty())
        .unwrap();
    with_cors(res, origin)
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
        path_and_query: path_and_query.clone(),
    });
    if sh.options.print_requests {
        // Method and path only: never a header, so never a credential.
        println!("request: {method} {path_and_query}");
    }

    let mut res = match cors_origin(sh, &req) {
        Some(origin) if method == Method::OPTIONS => preflight(origin),
        Some(origin) => with_cors(serve(sh, req).await, origin),
        None => serve(sh, req).await,
    };
    // With CORS on, every answer depends on `Origin`, so caches must key on it.
    if sh.options.cors_origin.is_some() {
        res.headers_mut()
            .insert(header::VARY, "Origin".parse().unwrap());
    }
    res
}

async fn serve(sh: &Shared, req: Request<Body>) -> Response<Body> {
    let method = req.method().clone();
    let pat = sh.options.pat.as_deref();
    let bearer = sh.options.bearer.as_deref();
    if (pat.is_some() || bearer.is_some())
        && !pat.is_some_and(|p| authorized(&req, p))
        && !bearer.is_some_and(|b| bearer_authorized(&req, b))
    {
        return unauthorized(sh, &req);
    }
    if sh.options.throttle_first > 0 {
        use std::sync::atomic::Ordering;
        let n = sh.throttled.fetch_add(1, Ordering::Relaxed);
        if n < sh.options.throttle_first {
            // UNVERIFIED: body modelled on the error envelope; the rate-limit doc names only
            // the status and `Retry-After`.
            let mut res = error(
                StatusCode::TOO_MANY_REQUESTS,
                "RequestBlockedException",
                "Request was blocked due to exceeding usage of resource.",
            );
            res.headers_mut()
                .insert(header::RETRY_AFTER, "1".parse().unwrap());
            return res;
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

    // As on the 25H2 VM: no api-version is accepted (200); a version above the latest is out of
    // range; the latest itself is in preview and needs the `-preview` suffix.
    if let Some(requested) = query.get("api-version") {
        let latest = &sh.options.max_api_version;
        let max = parse_version(latest).unwrap_or((7, 2));
        match parse_version(requested) {
            Some(v) if v < max => {}
            Some(v) if v == max && requested.contains("-preview") => {}
            Some(v) if v == max => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "VssInvalidPreviewVersionException",
                    &format!(
                        "The requested version \"{requested}\" of the resource is under preview. The -preview flag must be supplied in the api-version for such requests. For example: \"{requested}-preview\""
                    ),
                );
            }
            _ => {
                return error(
                    StatusCode::BAD_REQUEST,
                    "VssVersionOutOfRangeException",
                    &format!(
                        "The requested REST API version of {requested} is out of range for this server. The latest REST API version this server supports is {latest}."
                    ),
                );
            }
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
    // A team of the scenario project; the project route stands for its default team.
    let team = match prefix.get(2) {
        None => sc.team.as_str(),
        Some(t) => match sh.projects[0]
            .teams
            .iter()
            .find(|(_, n)| n.eq_ignore_ascii_case(t))
        {
            Some((_, n)) => n.as_str(),
            None => return not_found(),
        },
    };
    let is_post = *method == Method::POST;
    let list = |v: Vec<Value>| respond(StatusCode::OK, json!({ "count": v.len(), "value": v }));

    match (res.as_slice(), is_post) {
        // Collection-level project resources. `{p}` is the project's name or id.
        (["projects"], false) if prefix.len() == 1 => {
            // Paging with `$top` and `$skip`, as on 25H2 (which also sends an
            // `x-ms-continuationtoken` header on a partial page, not served here).
            let num = |k: &str, d: usize| query.get(k).and_then(|v| v.parse().ok()).unwrap_or(d);
            list(
                sh.projects
                    .iter()
                    .skip(num("$skip", 0))
                    .take(num("$top", 100))
                    .map(|p| json!({ "id": p.id, "name": p.name, "state": "wellFormed" }))
                    .collect(),
            )
        }
        (["projects", p, rest @ ..], false) if prefix.len() == 1 => {
            let Some(p) = sh.project(p) else {
                // As on 25H2: the teams of a missing project are a 400, the project a 404.
                if rest == ["teams"] {
                    return error(
                        StatusCode::BAD_REQUEST,
                        "ProjectDoesNotExistException",
                        &format!("VS800075: The project with id '{p}' does not exist, or you do not have permission to access it."),
                    );
                }
                return not_found();
            };
            project_resource(p, rest, query)
        }
        (["wit", "workitemtypes"], false) => list(
            sc.process
                .types
                .iter()
                .map(|t| {
                    // The scenario fields the type has (`process.fields[].types`).
                    let fields: Vec<Value> = sc
                        .process
                        .fields
                        .iter()
                        .filter(|f| f.on(&t.name))
                        .map(|f| json!({ "referenceName": f.reference_name, "name": f.name }))
                        .collect();
                    json!({
                        "name": t.name, "referenceName": t.reference_name, "color": t.color,
                        "isDisabled": false, "states": states_json(t), "fields": fields,
                    })
                })
                .collect(),
        ),
        (["wit", "workitemtypes", name, "states"], false) => {
            match sc
                .process
                .types
                .iter()
                .find(|t| t.name.eq_ignore_ascii_case(name))
            {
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
                        "defaultWorkItemType": { "name": l.default_type() },
                        "workItemTypes": names(&l.types),
                    })
                })
                .collect(),
            )
        }
        (["work", "backlogconfiguration"], false) if prefix.len() >= 2 => {
            respond(StatusCode::OK, backlog_config(sc))
        }
        // UNVERIFIED: the routes without a team segment answering for the default team, and
        // the response shapes (from Microsoft's REST reference; `timeFrame` and `url` left out).
        (["work", "teamsettings", "iterations"], false) if prefix.len() >= 2 => {
            let (paths, _) = sc.team_settings(team);
            list(
                paths
                    .iter()
                    .filter_map(|p| sc.iterations.iter().position(|i| i.path == *p))
                    .map(|n| {
                        let it = &sc.iterations[n];
                        let name = it.path.rsplit('\\').next().unwrap_or(&it.path);
                        json!({
                            "id": synthetic_guid(3, 0, n + 1), "name": name, "path": it.path,
                            "attributes": { "startDate": it.start, "finishDate": it.finish },
                        })
                    })
                    .collect(),
            )
        }
        // UNVERIFIED like the routes above; only `workingDays` (and a few constant keys) served.
        (["work", "teamsettings"], false) if prefix.len() >= 2 => {
            let settings = sc.teams.iter().find(|t| t.name.eq_ignore_ascii_case(team));
            let mut body =
                json!({ "bugsBehavior": "off", "defaultIterationMacro": "@currentIteration" });
            if let Some(days) = settings.and_then(|t| t.working_days.as_ref()) {
                body["workingDays"] = json!(days);
            }
            respond(StatusCode::OK, body)
        }
        (["work", "teamsettings", "iterations", id, "teamdaysoff"], false) if prefix.len() >= 2 => {
            let (paths, _) = sc.team_settings(team);
            let found = (0..sc.iterations.len())
                .find(|n| synthetic_guid(3, 0, n + 1).eq_ignore_ascii_case(id))
                .map(|n| sc.iterations[n].path.as_str())
                .filter(|p| paths.contains(p));
            let Some(path) = found else {
                return not_found();
            };
            let days_off: Vec<Value> = sc
                .teams
                .iter()
                .filter(|t| t.name.eq_ignore_ascii_case(team))
                .flat_map(|t| &t.days_off)
                .filter(|d| d.iteration == path)
                .map(|d| json!({ "start": format!("{}T00:00:00Z", d.start), "end": format!("{}T00:00:00Z", d.end) }))
                .collect();
            respond(StatusCode::OK, json!({ "daysOff": days_off }))
        }
        (["work", "teamsettings", "teamfieldvalues"], false) if prefix.len() >= 2 => {
            let (_, areas) = sc.team_settings(team);
            let values: Vec<Value> = areas
                .iter()
                .map(|a| json!({ "value": a.path, "includeChildren": a.include_children }))
                .collect();
            respond(
                StatusCode::OK,
                json!({
                    "field": { "referenceName": AREA_PATH },
                    "defaultValue": areas.first().map(|a| a.path.clone()),
                    "values": values,
                }),
            )
        }
        (["wit", "workitemrelationtypes"], false) => {
            let links = sc.process.link_types.iter().map(|l| {
                // Symmetric (network) links such as Related have no direction and no ends.
                let directional = l.topology != "network";
                let mut attributes = json!({
                    "usage": "workItemLink", "editable": false, "enabled": true,
                    "acyclic": directional, "directional": directional,
                    "topology": l.topology, "remote": false,
                });
                if directional {
                    attributes["isForward"] = json!(!l.reference_name.ends_with("-Reverse"));
                    attributes["oppositeEndReferenceName"] = json!(l.reverse);
                }
                json!({ "name": l.name, "referenceName": l.reference_name, "attributes": attributes })
            });
            // Links to work items in another organization, as Azure DevOps Services lists them.
            let remote = REMOTE_LINKS.iter().map(|(r, n, opposite)| {
                json!({ "name": n, "referenceName": r, "attributes": {
                    "usage": "workItemLink", "editable": false, "enabled": true,
                    "acyclic": false, "directional": true, "topology": "dependency",
                    "remote": true, "isForward": r.ends_with("-Forward"),
                    "oppositeEndReferenceName": opposite } })
            });
            // Links to resources, not to work items; the server lists them too.
            let resources = RESOURCE_LINKS.iter().map(|(r, n)| {
                json!({ "name": n, "referenceName": r,
                        "attributes": { "usage": "resourceLink", "editable": false, "enabled": true } })
            });
            list(links.chain(remote).chain(resources).collect())
        }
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

/// (reference name, name, opposite end) of the remote (cross-organization) work item link types
/// Azure DevOps Services lists with `remote: true`. The reference names are the ones a Services
/// organization reported; the display names are synthetic. WIQL link queries reject them.
const REMOTE_LINKS: [(&str, &str, &str); 2] = [
    (
        "System.LinkTypes.Remote.Dependency-Forward",
        "Remote Successor",
        "System.LinkTypes.Remote.Dependency-Reverse",
    ),
    (
        "System.LinkTypes.Remote.Dependency-Reverse",
        "Remote Predecessor",
        "System.LinkTypes.Remote.Dependency-Forward",
    ),
];

/// (reference name, name) of the resource link types the server lists.
const RESOURCE_LINKS: [(&str, &str); 3] = [
    ("AttachedFile", "Attached File"),
    ("Hyperlink", "Hyperlink"),
    ("ArtifactLink", "Artifact Link"),
];

// Synthetic fixed identifiers.
const GUID_PROJECT: &str = "00000000-0000-4000-8000-000000000001";
const GUID_TEAM: &str = "00000000-0000-4000-8000-000000000002";

impl Shared {
    /// A project of the collection by name (any case) or id.
    fn project(&self, name_or_id: &str) -> Option<&MockProject> {
        self.projects.iter().find(|p| {
            p.name.eq_ignore_ascii_case(name_or_id) || p.id.eq_ignore_ascii_case(name_or_id)
        })
    }

    /// The category of `state` for the item type `kind`, if the process knows the pair.
    fn category(&self, kind: &str, state: &str) -> Option<&str> {
        let t = self.sc.process.types.iter().find(|t| t.name == kind)?;
        let s = t.states.iter().find(|s| s.name == state)?;
        Some(s.category.as_str())
    }

    /// The values of item `idx` at `at` (Unix seconds; `None`: now, the item as written), as
    /// "History" in tools/scenario/README.md says. `None` before its first revision: the item
    /// does not exist yet. An item without revisions has its values throughout.
    fn item_at(&self, idx: usize, at: Option<i64>) -> Option<ItemValues> {
        let it = &self.sc.items[idx];
        let mut v = ItemValues {
            state: it.state.clone(),
            points: it.points,
            iteration: it.iteration.clone(),
            parent: self.parents[idx],
            blocked_reason: it.blocked_reason.clone(),
            blocked: it.blocked.clone(),
            assignee: it.assignee.clone(),
            changed_date: it.changed_date.clone(),
            state_change_date: it.state_change_date.clone(),
            activated_date: it.activated_date.clone(),
            closed_date: it.closed_date.clone(),
        };
        let revisions = &self.revisions[idx];
        let Some(at) = at.filter(|_| !revisions.is_empty()) else {
            return Some(v);
        };
        let past = revisions
            .iter()
            .map(|n| &self.sc.revisions[*n])
            .take_while(|r| crate::util::iso_secs(&r.date).is_some_and(|d| d <= at));
        let (mut seen, mut state_before) = (false, None::<String>);
        v.state_change_date = None;
        v.activated_date = None;
        v.closed_date = None;
        for r in past {
            seen = true;
            let text = |x: &Value| x.as_str().map(str::to_string);
            for (key, x) in &r.values {
                match key.as_str() {
                    "state" => v.state = text(x).unwrap_or_default(),
                    "points" => v.points = x.as_f64(),
                    "iteration" => v.iteration = text(x).unwrap_or_default(),
                    "parent" => v.parent = x.as_str().and_then(|k| self.ids.get(k).copied()),
                    "blockedReason" => v.blocked_reason = text(x),
                    "blocked" => v.blocked = text(x),
                    "assignee" => v.assignee = text(x),
                    _ => {}
                }
            }
            v.changed_date = Some(r.date.clone());
            if r.values.contains_key("state") && state_before.as_deref() != Some(&v.state) {
                v.state_change_date = Some(r.date.clone());
                match self.category(&it.kind, &v.state) {
                    Some("InProgress" | "Resolved") if v.activated_date.is_none() => {
                        v.activated_date = Some(r.date.clone());
                    }
                    Some("Completed") => v.closed_date = Some(r.date.clone()),
                    _ => {}
                }
                state_before = Some(v.state.clone());
            }
        }
        if self.category(&it.kind, &v.state) != Some("Completed") {
            v.closed_date = None;
        }
        seen.then_some(v)
    }

    /// The dependency links (predecessor, successor) at `at` (`None`: now): from their `added`
    /// date, or as soon as both items exist.
    fn deps_at(&self, at: Option<i64>) -> Vec<(u32, u32)> {
        let exists = |id: u32| self.item_at(id as usize - 1, at).is_some();
        self.deps
            .iter()
            .filter(|(p, s, added)| {
                at.is_none_or(|t| added.is_none_or(|a| a <= t) && exists(*p) && exists(*s))
            })
            .map(|(p, s, _)| (*p, *s))
            .collect()
    }
}

/// An item's values at one instant (`Shared::item_at`).
struct ItemValues {
    state: String,
    points: Option<f64>,
    iteration: String,
    parent: Option<u32>,
    blocked_reason: Option<String>,
    blocked: Option<String>,
    assignee: Option<String>,
    changed_date: Option<String>,
    state_change_date: Option<String>,
    activated_date: Option<String>,
    closed_date: Option<String>,
}

/// The instant of an `ASOF '<instant>'` clause (WIQL) or an `asOf` body field, as Unix seconds.
/// UNVERIFIED: the server's answer to an unreadable instant (here a 400).
fn as_of_secs(text: &str) -> Result<i64, Box<Response<Body>>> {
    crate::util::iso_secs(text).ok_or_else(|| {
        Box::new(error(
            StatusCode::BAD_REQUEST,
            "BadRequest",
            "The ASOF date is not a valid date.",
        ))
    })
}

/// `query` without its trailing `ASOF '<instant>'`, and the instant, if it has one.
fn split_as_of(query: &str) -> (&str, Option<&str>) {
    let lower = query.to_ascii_lowercase();
    let literal = lower
        .rfind(" asof '")
        .map(|at| (at, query[at + 7..].trim_end()));
    match literal {
        Some((at, l)) if l.ends_with('\'') && !l[..l.len() - 1].contains('\'') => {
            (&query[..at], Some(&l[..l.len() - 1]))
        }
        _ => (query, None),
    }
}

/// `GET {collection}/_apis/projects/{p}/{rest}`.
fn project_resource(
    p: &MockProject,
    rest: &[&str],
    query: &BTreeMap<String, String>,
) -> Response<Body> {
    let list = |v: Vec<Value>| respond(StatusCode::OK, json!({ "count": v.len(), "value": v }));
    match rest {
        [] => {
            let (team_id, team) = &p.teams[0];
            let mut body = json!({
                "id": p.id, "name": p.name, "state": "wellFormed",
                "defaultTeam": { "id": team_id, "name": team },
            });
            // As on 25H2: capabilities only with `includeCapabilities=true`.
            if query
                .get("includeCapabilities")
                .is_some_and(|v| v == "true")
            {
                body["capabilities"] = json!({
                    "processTemplate": {
                        "templateName": p.process_name, "templateTypeId": p.process_id,
                    },
                });
            }
            respond(StatusCode::OK, body)
        }
        ["teams"] => list(
            p.teams
                .iter()
                .map(|(id, name)| json!({ "id": id, "name": name, "projectId": p.id }))
                .collect(),
        ),
        _ => not_found(),
    }
}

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
            "defaultWorkItemType": { "name": l.default_type() },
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

/// `s` split on `sep` (lowercase ASCII, any case in `s`) outside string literals and
/// parentheses. Bytes are compared, so a non-ASCII character never splits.
fn split_top<'a>(s: &'a str, sep: &str) -> Vec<&'a str> {
    let lower = s.to_ascii_lowercase().into_bytes();
    let (mut out, mut start, mut depth, mut quoted) = (Vec::new(), 0, 0i32, false);
    let mut i = 0;
    while i < s.len() {
        match s.as_bytes()[i] {
            b'\'' => quoted = !quoted,
            b'(' if !quoted => depth += 1,
            b')' if !quoted => depth -= 1,
            _ if !quoted && depth == 0 && lower[i..].starts_with(sep.as_bytes()) => {
                out.push(&s[start..i]);
                i += sep.len();
                start = i;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    out.push(&s[start..]);
    out
}

/// One `[System.AreaPath] UNDER 'x'` or `= 'x'` condition (or the same on the iteration path).
struct AreaCondition {
    under: bool,
    path: String,
}

impl AreaCondition {
    fn matches(&self, area: &str) -> bool {
        let (area, path) = (area.to_ascii_lowercase(), self.path.to_ascii_lowercase());
        area == path || (self.under && area.starts_with(&format!("{path}\\")))
    }
}

/// Whether the `(` that starts `term` closes at its very end (outside string literals), so the
/// parentheses wrap the whole term, unlike `(a) OR (b)`.
fn wrapped(term: &str) -> bool {
    if !term.starts_with('(') || !term.ends_with(')') {
        return false;
    }
    let (mut depth, mut quoted) = (0i32, false);
    for (i, b) in term.bytes().enumerate() {
        match b {
            b'\'' => quoted = !quoted,
            b'(' if !quoted => depth += 1,
            b')' if !quoted => {
                depth -= 1;
                if depth == 0 {
                    return i == term.len() - 1;
                }
            }
            _ => {}
        }
    }
    false
}

/// One `[System.AreaPath] UNDER 'x'` or `= 'x'` condition, if `c` is one.
fn area_condition(c: &str, field: &str) -> Option<AreaCondition> {
    let c = c.trim();
    if !c.to_ascii_lowercase().starts_with(field) {
        return None;
    }
    let rest = c[field.len()..].trim_start();
    let (under, literal) = if rest.to_ascii_lowercase().starts_with("under ") {
        (true, &rest[6..])
    } else {
        (false, rest.strip_prefix('=')?)
    };
    let literal = literal.trim().strip_prefix('\'')?.strip_suffix('\'')?;
    Some(AreaCondition {
        under,
        path: literal.replace("''", "'"),
    })
}

/// The conditions of the query on the tree path field `path_field` (`System.AreaPath` or
/// `System.IterationPath`): one list per `AND` term whose `OR`ed conditions are all such
/// conditions (the shapes the app writes: `[field] UNDER` or `=` one literal), an item passing a
/// term when it matches any of them. Other terms are left out.
fn path_filter(query: &str, path_field: &str) -> Vec<Vec<AreaCondition>> {
    let field = format!("[{}]", path_field.to_ascii_lowercase());
    let Some(at) = query.to_ascii_lowercase().find(" where ") else {
        return Vec::new();
    };
    let mut out = Vec::new();
    for term in split_top(&query[at + 7..], " and ") {
        let mut term = term.trim();
        while wrapped(term) {
            term = term[1..term.len() - 1].trim();
        }
        let any: Option<Vec<AreaCondition>> = split_top(term, " or ")
            .into_iter()
            .map(|c| area_condition(c, &field))
            .collect();
        if let Some(any) = any.filter(|a| !a.is_empty()) {
            out.push(any);
        }
    }
    out
}

fn wiql(sh: &Shared, body: &[u8]) -> Response<Body> {
    let Some(text) = serde_json::from_slice::<Value>(body)
        .ok()
        .and_then(|v| v.get("query").and_then(Value::as_str).map(str::to_string))
    else {
        return error(StatusCode::BAD_REQUEST, "BadRequest", "Missing query.");
    };
    // `ASOF`: the items and values of that instant (README "History").
    let (query, as_of) = split_as_of(&text);
    let at = match as_of.map(as_of_secs).transpose() {
        Ok(at) => at,
        Err(res) => return *res,
    };
    let filter = type_filter(query);
    let areas = path_filter(query, AREA_PATH);
    let iterations = path_filter(query, ITERATION_PATH);
    let passes = |conds: &[Vec<AreaCondition>], value: &str| {
        conds.iter().all(|any| any.iter().any(|c| c.matches(value)))
    };
    let in_set = |idx: usize| {
        let it = &sh.sc.items[idx];
        sh.item_at(idx, at).is_some_and(|v| {
            filter.as_ref().is_none_or(|f| f.contains(&it.kind))
                && passes(&areas, sh.sc.area_of(it))
                && passes(&iterations, &v.iteration)
        })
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

    // Services refuses a link query that names a remote link type, naming the first one.
    // UNVERIFIED: the type key (the message is as a Services organization answered).
    if let Some((r, _, _)) = REMOTE_LINKS
        .iter()
        .find(|(r, _, _)| lower.contains(&format!("'{}'", r.to_ascii_lowercase())))
    {
        return error(
            StatusCode::BAD_REQUEST,
            "WorkItemTrackingQueryResultException",
            &format!("The value is not a valid name of Link Type. The error is caused by «'{r}'»."),
        );
    }
    let ids: BTreeSet<u32> = selected.iter().map(|i| id(*i)).collect();
    let mut rels = Vec::new();
    // The link types the query names as '<reference name>' (no name: hierarchy). Only Hierarchy
    // and Dependency links exist in the data. Naming only the reverse end returns each link
    // from the other side.
    let named = |r: &str| lower.contains(&format!("'{}'", r.to_ascii_lowercase()));
    let any_named = sh
        .sc
        .process
        .link_types
        .iter()
        .any(|l| named(&l.reference_name));
    let dep = named(DEP_FWD) || named(DEP_REV);
    let hierarchy = !any_named || named(HIERARCHY_FWD) || named(HIERARCHY_REV);
    if dep {
        let reverse = named(DEP_REV) && !named(DEP_FWD);
        let mut roots = BTreeSet::new();
        for (pred, succ) in &sh.deps_at(at) {
            if ids.contains(pred) && ids.contains(succ) {
                // A root row for each source before its first link, as on the 25H2 VM.
                let source = if reverse { succ } else { pred };
                if roots.insert(*source) {
                    rels.push(json!({ "rel": null, "source": null, "target": { "id": source } }));
                }
                rels.push(if reverse {
                    json!({ "rel": DEP_REV, "source": { "id": succ }, "target": { "id": pred } })
                } else {
                    json!({ "rel": DEP_FWD, "source": { "id": pred }, "target": { "id": succ } })
                });
            }
        }
    }
    if hierarchy {
        let reverse = named(HIERARCHY_REV) && !named(HIERARCHY_FWD);
        // Root rows (no source, no rel) come first, as the server returns them.
        let parent = |i: usize| sh.item_at(i, at).and_then(|v| v.parent);
        for i in &selected {
            if !parent(*i).is_some_and(|p| ids.contains(&p)) {
                rels.push(json!({ "rel": null, "source": null, "target": { "id": id(*i) } }));
            }
        }
        for i in &selected {
            if let Some(p) = parent(*i).filter(|p| ids.contains(p)) {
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
    // `asOf`: the values and links of that instant; an item that did not exist yet is omitted.
    let at = match req
        .get("asOf")
        .and_then(Value::as_str)
        .map(as_of_secs)
        .transpose()
    {
        Ok(at) => at,
        Err(res) => return *res,
    };
    let deps = sh.deps_at(at);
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
        let Some(v) = sh.item_at(idx, at) else {
            continue;
        };
        let mut f = Map::new();
        f.insert("System.Id".into(), json!(id));
        f.insert("System.TeamProject".into(), json!(sh.sc.project));
        f.insert("System.Title".into(), json!(it.title));
        f.insert("System.WorkItemType".into(), json!(it.kind));
        f.insert("System.State".into(), json!(v.state));
        f.insert(ITERATION_PATH.into(), json!(v.iteration));
        f.insert(AREA_PATH.into(), json!(sh.sc.area_of(it)));
        if !it.tags.is_empty() {
            f.insert("System.Tags".into(), json!(it.tags.join("; ")));
        }
        if let Some(a) = &v.assignee {
            // The scenario's people have no account on the server. As on the 25H2 VM, such an
            // identity has only the display name and a null id (no `uniqueName`).
            f.insert(
                "System.AssignedTo".into(),
                json!({ "displayName": a, "id": null }),
            );
        }
        if let Some(p) = it.priority {
            f.insert(PRIORITY.into(), json!(p));
        }
        if let Some(p) = v.points {
            f.insert(STORY_POINTS.into(), json!(p));
        }
        // Absent values are left out, as the server leaves out empty fields.
        for (name, value) in [
            (BLOCKED_REASON, &v.blocked_reason),
            (BLOCKED_FLAG, &v.blocked),
            (EXTERNAL_OWNER, &it.external_owner),
            (CHANGED_DATE, &v.changed_date),
            (STATE_CHANGE_DATE, &v.state_change_date),
            (ACTIVATED_DATE, &v.activated_date),
            (CLOSED_DATE, &v.closed_date),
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
            if let Some(p) = v.parent {
                rels.push(rel(HIERARCHY_REV, p));
            }
            for (pred, succ) in &deps {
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

#[cfg(test)]
mod shift_tests {
    use super::*;
    use crate::util::{iso_secs, shift_iso};

    #[test]
    fn shift_moves_whole_days_and_keeps_the_rest() {
        assert_eq!(shift_iso("2026-02-28T10:00:00Z", 1), "2026-03-01T10:00:00Z");
        assert_eq!(
            shift_iso("2026-01-05T00:00:00Z", -5),
            "2025-12-31T00:00:00Z"
        );
        assert_eq!(shift_iso("not a date", 3), "not a date");
    }

    #[test]
    fn newest_change_lands_on_now_and_spans_are_kept() {
        let mut sc: Scenario = serde_json::from_str(crate::SCENARIO).unwrap();
        let newest = |sc: &Scenario| {
            sc.items
                .iter()
                .filter_map(|i| i.changed_date.as_deref().and_then(iso_secs))
                .max()
                .unwrap()
        };
        let before = newest(&sc);
        let span = |it: &Iteration| {
            iso_secs(it.finish.as_deref().unwrap()).unwrap()
                - iso_secs(it.start.as_deref().unwrap()).unwrap()
        };
        let span0 = span(&sc.iterations[0]);
        let now = iso_secs("2031-07-20T15:30:00Z").unwrap();
        shift_dates(&mut sc, now);
        assert!((0..86_400).contains(&(now - newest(&sc))));
        assert_ne!(before, newest(&sc));
        assert_eq!(span0, span(&sc.iterations[0]));
    }
}
