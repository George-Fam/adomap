//! Auth, `api-version`, relation types, backlog levels and identity fields were checked against
//! an Azure DevOps Server 25H2 VM; unchecked REST shapes are marked `UNVERIFIED`.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::http::{header, Method, Request, Response, StatusCode};
use axum::Router;
use serde::Deserialize;
use serde_json::{json, Map, Value};

use crate::util::base64_decode;
use crate::{MockServer, Options, ProcessModel, Recorded};

#[derive(Debug, Deserialize)]
struct Scenario {
    collection: String,
    project: String,
    team: String,
    process: Process,
    #[serde(default, rename = "otherProjects")]
    other_projects: Vec<OtherProject>,
    #[serde(default, rename = "otherProcesses")]
    other_processes: Vec<OtherProcess>,
    #[serde(default)]
    iterations: Vec<Iteration>,
    #[serde(default)]
    teams: Vec<TeamSettings>,
    items: Vec<Item>,
    #[serde(default)]
    dependencies: Vec<Dependency>,
    #[serde(default)]
    revisions: Vec<Revision>,
}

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
    process: String,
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
    /// Fixed process template type id served by the mock; the VM server assigns its own.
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
    #[serde(default)]
    custom: bool,
    states: Vec<StateDef>,
    /// Inherited, and hidden by the process: projects do not list them, the process lists them twice.
    #[serde(default, rename = "hiddenStates")]
    hidden_states: Vec<StateDef>,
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
    #[serde(default)]
    default: Option<String>,
    #[serde(default, rename = "hiddenForNewTeam")]
    hidden_for_new_team: bool,
}

impl Backlogs {
    fn all(&self) -> impl Iterator<Item = &Backlog> {
        self.portfolio.iter().chain([&self.requirement, &self.task])
    }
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
    iterations: Vec<String>,
    areas: Vec<TeamArea>,
    #[serde(default, rename = "workingDays")]
    working_days: Option<Vec<String>>,
    #[serde(default, rename = "daysOff")]
    days_off: Vec<DayOff>,
}

#[derive(Debug, Deserialize)]
struct DayOff {
    iteration: String,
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
    #[serde(default, rename = "remainingWork")]
    remaining_work: Option<f64>,
    #[serde(default)]
    priority: Option<i64>,
    #[serde(default)]
    assignee: Option<String>,
    #[serde(default, rename = "blockedReason")]
    blocked_reason: Option<String>,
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
    #[serde(default)]
    added: Option<String>,
}

const AREA_PATH: &str = "System.AreaPath";
const ITERATION_PATH: &str = "System.IterationPath";
const STORY_POINTS: &str = "Microsoft.VSTS.Scheduling.StoryPoints";
const REMAINING_WORK: &str = "Microsoft.VSTS.Scheduling.RemainingWork";
const PRIORITY: &str = "Microsoft.VSTS.Common.Priority";
const BLOCKED_REASON: &str = "Custom.BlockingReason";
const EXTERNAL_OWNER: &str = "Custom.ExternalOwner";
const BLOCKED_FLAG: &str = "Microsoft.VSTS.CMMI.Blocked";
const CHANGED_DATE: &str = "System.ChangedDate";
const AUTHORIZED_DATE: &str = "System.AuthorizedDate";
const STATE_CHANGE_DATE: &str = "Microsoft.VSTS.Common.StateChangeDate";
const ACTIVATED_DATE: &str = "Microsoft.VSTS.Common.ActivatedDate";
const CLOSED_DATE: &str = "Microsoft.VSTS.Common.ClosedDate";
const TARGET_DATE: &str = "Microsoft.VSTS.Scheduling.TargetDate";
const STACK_RANK: &str = "Microsoft.VSTS.Common.StackRank";
const HIERARCHY_FWD: &str = "System.LinkTypes.Hierarchy-Forward";
const HIERARCHY_REV: &str = "System.LinkTypes.Hierarchy-Reverse";
const DEP_FWD: &str = "System.LinkTypes.Dependency-Forward";
const DEP_REV: &str = "System.LinkTypes.Dependency-Reverse";

struct Shared {
    sc: Scenario,
    options: Options,
    tls: bool,
    parents: Vec<Option<u32>>,
    deps: Vec<(u32, u32, Option<i64>)>,
    ids: BTreeMap<String, u32>,
    revisions: Vec<Vec<usize>>,
    projects: Vec<MockProject>,
    log: Arc<Mutex<Vec<Recorded>>>,
    throttled: std::sync::atomic::AtomicUsize,
    // Built once per start: a big scenario has hundreds of pages, and its rows never change. By `fields`.
    revision_rows: Mutex<BTreeMap<Option<String>, Arc<Vec<Value>>>>,
    link_rows: std::sync::OnceLock<Vec<Value>>,
}

struct MockProject {
    id: String,
    name: String,
    process_id: String,
    process_name: String,
    teams: Vec<(String, String)>,
}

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

fn scenario_teams(sc: &Scenario) -> Vec<(String, String)> {
    let others = sc.teams.iter().filter(|t| t.name != sc.team);
    let mut out = vec![(GUID_TEAM.to_string(), sc.team.clone())];
    for (j, t) in others.enumerate() {
        out.push((synthetic_guid(2, 0, j + 1), t.name.clone()));
    }
    out
}

fn synthetic_guid(kind: usize, n: usize, m: usize) -> String {
    format!("00000000-0000-4000-8000-0000000{kind}{n:02}{m:02}")
}

fn now_secs() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs() as i64)
}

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

/// The first link of the scenario that closes a loop, as Azure DevOps Server 25H2 refuses it
/// (TF201035, HTTP 500 inside the batch answer): directly or through a chain of links.
pub fn link_loop(scenario: &str) -> Option<String> {
    let sc: Scenario = serde_json::from_str(scenario).expect("invalid scenario JSON");
    let mut after: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for d in &sc.dependencies {
        let (from, to) = (d.predecessor.as_str(), d.successor.as_str());
        if let Some(chain) = path(&after, to, from) {
            return Some(format!(
                "scenario link {from} -> {to} closes a loop ({from} -> {}). Azure DevOps Server \
                 refuses such a link (TF201035). Remove it, or allow loops with --allow-link-loops.",
                chain.join(" -> ")
            ));
        }
        after.entry(from).or_default().push(to);
    }
    None
}

fn path<'a>(
    after: &BTreeMap<&'a str, Vec<&'a str>>,
    from: &'a str,
    to: &str,
) -> Option<Vec<&'a str>> {
    let mut came_from = BTreeMap::from([(from, from)]);
    let mut open = vec![from];
    while let Some(at) = open.pop() {
        if at == to {
            let mut chain = vec![at];
            while let Some(&last) = chain.last().filter(|&&last| last != from) {
                chain.push(came_from[last]);
            }
            chain.reverse();
            return Some(chain);
        }
        for &next in after.get(at).into_iter().flatten() {
            came_from.entry(next).or_insert_with(|| {
                open.push(next);
                at
            });
        }
    }
    None
}

pub async fn start(scenario: &str, options: Options, port: u16) -> MockServer {
    if !options.allow_link_loops && !options.without_dependencies {
        if let Some(refused) = link_loop(scenario) {
            panic!("{refused}");
        }
    }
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
        revision_rows: Mutex::default(),
        link_rows: std::sync::OnceLock::new(),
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

fn respond(status: StatusCode, body: Value) -> Response<Body> {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(body.to_string()))
        .unwrap()
}

// UNVERIFIED: error body modelled on the usual `{ message, typeKey, errorCode }` envelope.
fn error(status: StatusCode, type_key: &str, message: &str) -> Response<Body> {
    respond(
        status,
        json!({ "$id": "1", "innerException": null, "message": message,
                "typeKey": type_key, "errorCode": 0, "eventId": 0 }),
    )
}

const BOM: &str = "\u{feff}";

// Matches Azure DevOps Server 25H2: 401 with one challenge per scheme and a UTF-8 BOM.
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

/// Mimics the web extension, which authenticates with the host's bearer token.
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

// Browsers send CORS preflights without credentials, so this runs before auth.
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
    let refused = sh.options.refuse_path.lock().unwrap().clone();
    if refused.is_some_and(|p| req.uri().path().contains(&p)) {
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
                return preview_refused(requested);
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

fn preview_refused(version: &str) -> Response<Body> {
    error(
        StatusCode::BAD_REQUEST,
        "VssInvalidPreviewVersionException",
        &format!(
            "The requested version \"{version}\" of the resource is under preview. The -preview flag must be supplied in the api-version for such requests. For example: \"{version}-preview\""
        ),
    )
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
    let changed = sh.options.changed_process.lock().unwrap().clone();
    let changed: Option<Process> =
        changed.map(|p| serde_json::from_value(p).expect("invalid changed process"));
    let process = changed.as_ref().unwrap_or(&sc.process);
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
        (["projects"], false) if prefix.len() == 1 => {
            // 25H2 also sends `x-ms-continuationtoken` on partial pages, omitted here.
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
            project_resource(p, rest, query, sh.options.process_model)
        }
        (["work", "processes", rest @ ..], false) if prefix.len() == 1 => {
            process_resource(sh, process, rest, query)
        }
        (["wit", "workitemtypes"], false) => list(
            process
                .types
                .iter()
                .map(|t| {
                    let fields: Vec<Value> = process
                        .fields
                        .iter()
                        .filter(|f| f.on(&t.name))
                        .map(|f| json!({ "referenceName": f.reference_name, "name": f.name }))
                        .collect();
                    json!({
                        "name": t.name, "referenceName": t.reference_name, "color": t.color,
                        "isDisabled": false, "states": states_json(t, sh.options.process_model),
                        "fields": fields,
                    })
                })
                .collect(),
        ),
        (["wit", "workitemtypes", name, "states"], false) => {
            match process
                .types
                .iter()
                .find(|t| t.name.eq_ignore_ascii_case(name))
            {
                Some(t) => list(states_json(t, sh.options.process_model)),
                None => not_found(),
            }
        }
        (["wit", "workitemtypecategories"], false) => {
            let levels = process.backlogs.all().filter(|l| !l.types.is_empty());
            let levels = levels.map(|l| {
                json!({
                    "name": l.name, "referenceName": l.category,
                    "defaultWorkItemType": { "name": l.default_type() },
                    "workItemTypes": names(&l.types),
                })
            });
            let bugs = process.types.iter().filter(|t| t.name == BUG).map(|t| {
                json!({
                    "name": "Bug Category", "referenceName": "Microsoft.BugCategory",
                    "defaultWorkItemType": { "name": t.name },
                    "workItemTypes": [{ "name": t.name }],
                })
            });
            list(levels.chain(bugs).collect())
        }
        (["work", "backlogconfiguration"], false) if prefix.len() >= 2 => {
            let config = backlog_config(process, prefix.len() == 3, sh.options.new_team);
            respond(StatusCode::OK, config)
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
        (["wit", "reporting", "workitemrevisions"], false) if prefix.len() >= 2 => {
            let fields = query.get("fields").cloned();
            let rows = sh
                .revision_rows
                .lock()
                .unwrap()
                .entry(fields)
                .or_insert_with_key(|fields| Arc::new(revision_feed(sh, fields.as_ref())))
                .clone();
            feed_page(&rows, query)
        }
        (["wit", "reporting", "workitemlinks"], false) if prefix.len() >= 2 => {
            feed_page(sh.link_rows.get_or_init(|| link_feed(sh)), query)
        }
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

// Cross-org link types listed by Azure DevOps Services with `remote: true`; WIQL link queries reject them.
// Reference names are Services identifiers; display names are synthetic.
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

const RESOURCE_LINKS: [(&str, &str); 3] = [
    ("AttachedFile", "Attached File"),
    ("Hyperlink", "Hyperlink"),
    ("ArtifactLink", "Artifact Link"),
];

const GUID_PROJECT: &str = "00000000-0000-4000-8000-000000000001";
const GUID_TEAM: &str = "00000000-0000-4000-8000-000000000002";

impl Shared {
    fn project(&self, name_or_id: &str) -> Option<&MockProject> {
        self.projects.iter().find(|p| {
            p.name.eq_ignore_ascii_case(name_or_id) || p.id.eq_ignore_ascii_case(name_or_id)
        })
    }

    fn category(&self, kind: &str, state: &str) -> Option<&str> {
        let t = self.sc.process.types.iter().find(|t| t.name == kind)?;
        let s = t.states.iter().find(|s| s.name == state)?;
        Some(s.category.as_str())
    }

    fn item_at(&self, idx: usize, at: Option<i64>) -> Option<ItemValues> {
        let it = &self.sc.items[idx];
        let mut v = ItemValues {
            state: it.state.clone(),
            points: it.points,
            remaining_work: it.remaining_work,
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
                    "remainingWork" => v.remaining_work = x.as_f64(),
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
        // The server cannot link to a parent that did not exist yet at this instant.
        if let Some(p) = v.parent {
            let born = self.revisions[p as usize - 1]
                .first()
                .and_then(|n| crate::util::iso_secs(&self.sc.revisions[*n].date));
            if born.is_some_and(|b| b > at) {
                v.parent = None;
            }
        }
        seen.then_some(v)
    }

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

struct ItemValues {
    state: String,
    points: Option<f64>,
    remaining_work: Option<f64>,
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

// UNVERIFIED: the server's answer to an unreadable instant (here a 400).
fn as_of_secs(text: &str) -> Result<i64, Box<Response<Body>>> {
    crate::util::iso_secs(text).ok_or_else(|| {
        Box::new(error(
            StatusCode::BAD_REQUEST,
            "BadRequest",
            "The ASOF date is not a valid date.",
        ))
    })
}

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

fn project_resource(
    p: &MockProject,
    rest: &[&str],
    query: &BTreeMap<String, String>,
    model: ProcessModel,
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
                if model == ProcessModel::Xml {
                    body["capabilities"]["processTemplate"] =
                        json!({ "templateName": p.process_name });
                }
            }
            respond(StatusCode::OK, body)
        }
        // As on 25H2: in preview only, and no such property for an inherited process. The server
        // writes this id without dashes.
        ["properties"] => {
            let version = query.get("api-version").map_or("", String::as_str);
            if !version.contains("-preview") {
                return preview_refused(version);
            }
            let name = "System.ProcessTemplateTypeAtCreation";
            let asked = query
                .get("keys")
                .is_none_or(|k| k.split(',').any(|k| k == name));
            let value = p.process_id.replace('-', "");
            let row = json!({ "name": name, "value": value });
            let there = model == ProcessModel::Xml && asked;
            list(there.then_some(row).into_iter().collect())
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

/// The type that each team places itself: in the bug category, on no level of the process.
const BUG: &str = "Bug";
/// The system process Agile, the same id on every server.
const PARENT_PROCESS: &str = "adcc42ab-9882-485e-a3ed-7678f01f66bc";
/// The parent that a system process names.
const NO_PROCESS: &str = "00000000-0000-0000-0000-000000000000";
const ORDERED: &str = "System.OrderedBehavior";
const PORTFOLIO: &str = "System.PortfolioBacklogBehavior";
const REQUIREMENT: &str = "System.RequirementBacklogBehavior";

/// The process's own id of a level. A project names the levels of the parent process by their
/// category; an added level has the same id in both.
fn behavior_id(l: &Backlog) -> &str {
    match l.category.as_str() {
        "Microsoft.EpicCategory" => "Microsoft.VSTS.Agile.EpicBacklogBehavior",
        "Microsoft.FeatureCategory" => "Microsoft.VSTS.Agile.FeatureBacklogBehavior",
        "Microsoft.RequirementCategory" => REQUIREMENT,
        "Microsoft.TaskCategory" => "System.TaskBacklogBehavior",
        added => added,
    }
}

/// As measured on 25H2. Only the scenario's process has details; the others are listed by name.
fn process_resource(
    sh: &Shared,
    process: &Process,
    rest: &[&str],
    query: &BTreeMap<String, String>,
) -> Response<Body> {
    let model = sh.options.process_model;
    let version = query.get("api-version").map_or("", String::as_str);
    if model == ProcessModel::PreviewOnly && !version.contains("-preview") {
        return preview_refused(version);
    }
    let list = |v: Vec<Value>| respond(StatusCode::OK, json!({ "count": v.len(), "value": v }));
    let expands = |what: &str| {
        let asked = query.get("$expand").map_or("", String::as_str);
        asked.split(',').any(|e| e.eq_ignore_ascii_case(what))
    };
    match rest {
        [] => {
            let own = (&process.name, &sh.sc.process.id);
            let others = sh.sc.other_processes.iter().map(|p| (&p.name, &p.id));
            let one = |(name, id): (&String, &String)| {
                let (kind, parent) = match model {
                    ProcessModel::Xml => ("custom", NO_PROCESS),
                    _ => ("inherited", PARENT_PROCESS),
                };
                json!({
                    "typeId": id, "name": name, "isEnabled": true, "isDefault": false,
                    "customizationType": kind, "parentProcessTypeId": parent,
                })
            };
            list([own].into_iter().chain(others).map(one).collect())
        }
        [id, ..] if model == ProcessModel::Xml || !id.eq_ignore_ascii_case(&sh.sc.process.id) => {
            not_found()
        }
        [_, "workitemtypes"] => {
            let one = |t: &TypeDef| {
                let mut out = json!({
                    "name": t.name, "referenceName": t.reference_name, "color": t.color,
                    "customization": if t.custom { "custom" } else { "inherited" },
                    "isDisabled": false,
                });
                if expands("states") {
                    out["states"] = process_states(t);
                }
                if expands("behaviors") {
                    let levels = process.backlogs.all();
                    out["behaviors"] = levels
                        .filter(|l| t.name != BUG && l.types.contains(&t.name))
                        .map(|l| {
                            json!({
                                "behavior": { "id": behavior_id(l) },
                                "isDefault": l.default_type() == t.name,
                            })
                        })
                        .collect();
                }
                out
            };
            list(process.types.iter().map(one).collect())
        }
        [_, "behaviors"] => {
            let row = |name: &str, id: &str, rank: i64, parent: Option<&str>| {
                let mut out = json!({
                    "name": name, "referenceName": id, "rank": rank,
                    "inherits": parent.map(|p| json!({ "behaviorRefName": p })),
                });
                if expands("combinedFields") {
                    let mut fields = vec![STACK_RANK];
                    if id == REQUIREMENT {
                        fields.push(STORY_POINTS);
                    }
                    let fields = fields.iter().map(|f| json!({ "referenceName": f }));
                    out["fields"] = fields.collect();
                }
                out
            };
            let portfolio = process.backlogs.portfolio.len();
            let levels = process.backlogs.all().enumerate().map(|(n, l)| {
                let parent = if n < portfolio { PORTFOLIO } else { ORDERED };
                // The scenario's ranks start at 0, the server's at 10: 0 marks the abstract ones.
                row(&l.name, behavior_id(l), (l.rank + 1) * 10, Some(parent))
            });
            let bases = [
                row("Ordered", ORDERED, 0, None),
                row("Portfolio", PORTFOLIO, 0, Some(ORDERED)),
            ];
            list(levels.chain(bases).collect())
        }
        _ => not_found(),
    }
}

/// A hidden state is listed twice: as the parent process has it, and once more with `hidden`.
fn process_states(t: &TypeDef) -> Value {
    let row =
        |s: &StateDef| json!({ "name": s.name, "color": s.color, "stateCategory": s.category });
    let hidden = t.hidden_states.iter().map(|s| {
        let mut out = row(s);
        out["hidden"] = json!(true);
        out
    });
    let inherited = t.states.iter().chain(&t.hidden_states).map(row);
    inherited.chain(hidden).collect()
}

fn names(types: &[String]) -> Vec<Value> {
    types.iter().map(|t| json!({ "name": t })).collect()
}

/// As on 25H2 with the XML process model: a type's own category is `Resolved` for a state of that
/// name, whatever the mapping says.
fn states_json(t: &TypeDef, model: ProcessModel) -> Vec<Value> {
    t.states
        .iter()
        .map(|s| {
            let category = match model {
                ProcessModel::Xml if s.name == "Resolved" => "Resolved",
                _ => &s.category,
            };
            json!({ "name": s.name, "color": s.color, "category": category })
        })
        .collect()
}

/// As on 25H2: only the answer for a team has bugs on the level that the team chose. A new default
/// team hides levels also in the answer without a team.
fn backlog_config(process: &Process, team: bool, new_team: bool) -> Value {
    let level = |l: &Backlog| {
        let types = l.types.iter().filter(|t| team || *t != BUG);
        json!({
            "id": l.category, "name": l.name, "rank": l.rank,
            "workItemTypes": types.map(|t| json!({ "name": t })).collect::<Vec<_>>(),
            "defaultWorkItemType": { "name": l.default_type() },
            "isHidden": new_team && l.hidden_for_new_team,
        })
    };
    let b = &process.backlogs;
    // As on 25H2: only the process itself lists a level without types.
    let portfolio = b.portfolio.iter().filter(|l| !l.types.is_empty());
    let mapped: Vec<Value> = process
        .types
        .iter()
        .map(|t| {
            let states: Map<String, Value> = t
                .states
                .iter()
                // As on 25H2 with both process models.
                .filter(|s| s.category != "Removed")
                .map(|s| (s.name.clone(), json!(s.category)))
                .collect();
            json!({ "workItemTypeName": t.name, "states": states })
        })
        .collect();
    // UNVERIFIED: the "Effort" and "Order" role keys. Order is Stack Rank, as in Agile.
    json!({
        "portfolioBacklogs": portfolio.map(level).collect::<Vec<_>>(),
        "requirementBacklog": level(&b.requirement),
        "taskBacklog": level(&b.task),
        "workItemTypeMappedStates": mapped,
        "bugsBehavior": "asTasks",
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

fn excluded(query: &str, start: &str) -> BTreeSet<String> {
    let lower = query.to_ascii_lowercase();
    lower
        .match_indices(start)
        .filter_map(|(at, _)| query[at + start.len()..].split('\'').next())
        .map(str::to_string)
        .collect()
}

// Detects an `OR` that joins conditions from different groups (source, target, link type).
// The mock is deliberately strict and refuses these with 400 so no query relies on them.
// UNVERIFIED: whether the real server refuses them, and its status, type key, and message.
fn mixes_link_groups(clause: &str) -> bool {
    let mut clause = clause.trim();
    while wrapped(clause) {
        clause = clause[1..clause.len() - 1].trim();
    }
    if split_top(clause, " or ").len() > 1 {
        let lower = clause.to_ascii_lowercase();
        let groups = ["[source].", "[target].", "[system.links.linktype]"];
        return groups.iter().filter(|g| lower.contains(*g)).count() > 1;
    }
    let all = split_top(clause, " and ");
    all.len() > 1 && all.into_iter().any(mixes_link_groups)
}

// `sep` must be lowercase ASCII; matching ASCII bytes keeps UTF-8 slice boundaries valid.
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
    let (query, as_of) = split_as_of(&text);
    let at = match as_of.map(as_of_secs).transpose() {
        Ok(at) => at,
        Err(res) => return *res,
    };
    let filter = type_filter(query);
    let not_source = excluded(query, "[source].[system.state] <> '");
    let not_target = excluded(query, "[target].[system.state] <> '");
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

    let filters = lower.find(" where ").map(|at| &query[at + 7..]);
    let filters = filters.map(|f| f.rsplit_once(" MODE ").map_or(f, |(f, _)| f));
    if filters.is_some_and(mixes_link_groups) {
        return error(
            StatusCode::BAD_REQUEST,
            "WorkItemTrackingQueryException",
            "Source, target and link type conditions can only be joined with AND.",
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
        let stays = |id: u32, not: &BTreeSet<String>| {
            sh.item_at(id as usize - 1, at)
                .is_some_and(|v| !not.contains(&v.state))
        };
        for (pred, succ) in &sh.deps_at(at) {
            let (source, other) = if reverse { (succ, pred) } else { (pred, succ) };
            if ids.contains(pred)
                && ids.contains(succ)
                && stays(*source, &not_source)
                && stays(*other, &not_target)
            {
                // A root row for each source before its first link, as on the 25H2 VM.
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

fn fields_of(sh: &Shared, idx: usize, v: &ItemValues) -> Map<String, Value> {
    let it = &sh.sc.items[idx];
    let mut f = Map::new();
    f.insert("System.Id".into(), json!(idx + 1));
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
    if let Some(w) = v.remaining_work {
        f.insert(REMAINING_WORK.into(), json!(w));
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
    f
}

// Smaller than Server 25H2's 1,000 so the synthetic scenario exercises pagination.
const FEED_PAGE: usize = 100;

fn feed_page(rows: &[Value], query: &BTreeMap<String, String>) -> Response<Body> {
    let from = query
        .get("continuationToken")
        .and_then(|t| t.parse().ok())
        .unwrap_or(0);
    let end = rows.len().min(from + FEED_PAGE);
    let values = rows.get(from..end).unwrap_or_default();
    respond(
        StatusCode::OK,
        json!({ "values": values, "continuationToken": end.to_string(),
                "isLastBatch": end == rows.len() }),
    )
}

// Date for items without scenario revisions so they exist at every instant, matching `ASOF`.
const ALWAYS: &str = "1970-01-01T00:00:00Z";

impl Shared {
    fn dates(&self, idx: usize) -> Vec<&str> {
        let own = self.revisions[idx].iter();
        let dates: Vec<&str> = own.map(|n| self.sc.revisions[*n].date.as_str()).collect();
        if dates.is_empty() {
            vec![ALWAYS]
        } else {
            dates
        }
    }
}

// The scenario has no title, type, area, or tag history and no deleted or moved items, so every row uses current values.
fn revision_feed(sh: &Shared, fields: Option<&String>) -> Vec<Value> {
    let wanted: Option<Vec<String>> =
        fields.map(|f| f.split(',').map(str::to_ascii_lowercase).collect());
    let mut rows = Vec::new();
    for idx in 0..sh.sc.items.len() {
        for (n, date) in sh.dates(idx).into_iter().enumerate() {
            let Some(v) = sh.item_at(idx, crate::util::iso_secs(date)) else {
                continue;
            };
            let mut f = fields_of(sh, idx, &v);
            f.insert(CHANGED_DATE.into(), json!(date));
            f.insert(AUTHORIZED_DATE.into(), json!(date));
            if let Some(w) = &wanted {
                f.retain(|k, _| w.contains(&k.to_ascii_lowercase()));
            }
            rows.push((date, json!({ "id": idx + 1, "rev": n + 1, "fields": f })));
        }
    }
    rows.sort_by_key(|(date, _)| crate::util::iso_secs(date));
    rows.into_iter().map(|(_, row)| row).collect()
}

fn link_feed(sh: &Shared) -> Vec<Value> {
    let secs = crate::util::iso_secs;
    let mut events: Vec<(&str, &str, u32, u32, bool)> = Vec::new();
    let births: Vec<&str> = (0..sh.sc.items.len()).map(|i| sh.dates(i)[0]).collect();
    // Many items share a date, and each date is looked at for every item.
    let moments: BTreeSet<&str> = births.iter().copied().collect();
    for idx in 0..sh.sc.items.len() {
        let mut dates = sh.dates(idx);
        dates.extend(&moments);
        dates.sort_by_key(|d| secs(d));
        let child = idx as u32 + 1;
        let mut parent = None;
        for date in dates {
            let now = sh.item_at(idx, secs(date)).and_then(|v| v.parent);
            if now != parent {
                events.extend(parent.map(|p| (date, HIERARCHY_FWD, p, child, false)));
                events.extend(now.map(|p| (date, HIERARCHY_FWD, p, child, true)));
                parent = now;
            }
        }
    }
    let scenario = sh.sc.dependencies.iter().map(|d| d.added.as_deref());
    for ((pred, succ, _), added) in sh.deps.iter().zip(scenario) {
        let ends = [births[*pred as usize - 1], births[*succ as usize - 1]];
        let date = ends.into_iter().chain(added).max_by_key(|d| secs(d));
        events.push((date.unwrap_or(ALWAYS), DEP_FWD, *pred, *succ, true));
    }
    events.sort_by_key(|e| secs(e.0));
    let project = &sh.projects[0].id;
    events
        .into_iter()
        .map(|(date, kind, source, target, active)| {
            json!({ "rel": kind.trim_end_matches("-Forward"), "attributes": {
                "linkType": kind, "sourceId": source, "targetId": target,
                "isActive": active, "changedDate": date,
                "changedOperation": if active { "create" } else { "remove" },
                "changedBy": { "displayName": "Morgan Example" }, "comment": null,
                "sourceProjectId": project, "targetProjectId": project } })
        })
        .collect()
}

fn batch(sh: &Shared, body: &[u8], host: &str) -> Response<Body> {
    let Ok(req) = serde_json::from_slice::<Value>(body) else {
        return error(StatusCode::BAD_REQUEST, "BadRequest", "Invalid JSON body.");
    };
    let Some(ids) = req.get("ids").and_then(Value::as_array) else {
        return error(StatusCode::BAD_REQUEST, "BadRequest", "Missing ids.");
    };
    if ids.len() > 200 {
        // Azure DevOps Server 25H2 answers 500, not 400. UNVERIFIED: the words after the code.
        return error(
            StatusCode::INTERNAL_SERVER_ERROR,
            "VssServiceException",
            "VS403474: The maximum number of work item IDs per request is 200.",
        );
    }
    let relations = matches!(
        req.get("$expand").and_then(Value::as_str),
        Some(e) if e.eq_ignore_ascii_case("relations") || e.eq_ignore_ascii_case("all")
    );
    let wanted: Option<BTreeSet<String>> = req.get("fields").and_then(Value::as_array).map(|a| {
        a.iter()
            .filter_map(|v| v.as_str().map(str::to_ascii_lowercase))
            .collect()
    });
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
        let Some(v) = sh.item_at(idx, at) else {
            continue;
        };
        let mut f = fields_of(sh, idx, &v);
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
