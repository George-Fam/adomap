//! End to end: the real adapter (`AzureDevOpsSource`, PAT auth, built-in presets) against the
//! in-process mock server serving `tools/scenario/scenario.json`. Expected values are derived
//! from the scenario file, not retyped.
use std::collections::BTreeMap;

use adomap_app::domain::dto::SettingsForm;
use adomap_app::domain::error::{AppError, ErrorCode};
use adomap_app::domain::history::{HistoryItem, HistoryRequest, HistorySnapshot};
use adomap_app::domain::profile::{DependencyLink, Detection, NoteSeverity, Profile};
use adomap_app::domain::secret::Secret;
use adomap_app::domain::settings::{
    is_provisional_id, Connection, ProfileSource, ProjectEntry, ProjectOverlay, Settings, Target,
};
use adomap_app::domain::work_item::{Dependency, StateCategory};
use adomap_app::infra::auth::DefaultAuthFactory;
use adomap_app::infra::azure_devops::AzureDevOpsSource;
use adomap_app::infra::file_store::FileStore;
use adomap_app::infra::presets::BuiltinPresets;
use adomap_app::services::app_service::AppService;
use adomap_app::services::ports::{
    AuthFactory, Authenticator, HistorySource, PresetCatalog, ProcessSource, ProjectSource,
    SecretStore, WorkItemSource,
};
use adomap_mock::{MockServer, Options, SCENARIO};
use serde_json::Value;

const PAT: &str = "synthetic-pat-0001";

fn scenario() -> Value {
    serde_json::from_str(SCENARIO).unwrap()
}

fn s(v: &Value) -> &str {
    v.as_str().unwrap()
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|x| s(x).to_string())
        .collect()
}

fn category(name: &str) -> StateCategory {
    match name {
        "Proposed" => StateCategory::Proposed,
        "InProgress" => StateCategory::InProgress,
        "Resolved" => StateCategory::Resolved,
        "Completed" => StateCategory::Completed,
        "Removed" => StateCategory::Removed,
        other => panic!("unknown scenario category {other}"),
    }
}

fn settings(mock: &MockServer) -> Target {
    let sc = scenario();
    let connection = Connection {
        server_url: mock.base_url.clone(),
        collection: s(&sc["collection"]).into(),
        api_version: "7.1".into(),
        allow_http: mock.base_url.starts_with("http://"),
        ..Connection::default()
    };
    Target::new(connection, s(&sc["project"]))
}

fn pat_auth(settings: &Target, token: &str) -> Box<dyn Authenticator> {
    DefaultAuthFactory
        .authenticator(&settings.connection, Some(Secret::new(token)))
        .unwrap()
}

async fn mock(options: Options) -> MockServer {
    MockServer::start(
        SCENARIO,
        Options {
            pat: Some(PAT.into()),
            ..options
        },
    )
    .await
}

async fn detect(settings: &Target, auth: &dyn Authenticator) -> Detection {
    AzureDevOpsSource
        .detect(settings, auth, &BuiltinPresets.presets())
        .await
        .unwrap_or_else(|e| panic!("detect: {e}"))
}

/// Levels top-down as the scenario's backlogs say: portfolio by rank (highest first), then
/// requirements, then tasks.
fn expected_levels(sc: &Value) -> Vec<Vec<String>> {
    let b = &sc["process"]["backlogs"];
    let mut portfolio: Vec<&Value> = b["portfolio"].as_array().unwrap().iter().collect();
    portfolio.sort_by_key(|l| std::cmp::Reverse(l["rank"].as_i64().unwrap()));
    portfolio
        .into_iter()
        .chain([&b["requirement"], &b["task"]])
        .map(|l| strings(&l["types"]))
        .collect()
}

fn check_detection(d: &Detection) {
    let sc = scenario();
    let p = &d.profile;
    let levels: Vec<Vec<String>> = p.levels.iter().map(|l| l.types.clone()).collect();
    assert_eq!(levels, expected_levels(&sc), "levels");

    // Every state of every type, custom ones included, in the scenario's category.
    for t in sc["process"]["types"].as_array().unwrap() {
        for st in t["states"].as_array().unwrap() {
            assert_eq!(
                p.category_of(s(&t["name"]), s(&st["name"])),
                Some(category(s(&st["category"]))),
                "{} / {}",
                t["name"],
                st["name"]
            );
        }
    }

    let story_points = field_ref(&sc, "Story Points");
    assert_eq!(p.fields.points, story_points, "points field");
    // Standard optional fields come from the presets when the server lists them; rank from the
    // backlog's order role. Custom ones and the blocked/dependency lists are left to the user.
    assert_eq!(p.fields.changed_date, field_ref(&sc, "Changed Date"));
    assert_eq!(
        p.fields.state_change_date,
        field_ref(&sc, "State Change Date")
    );
    assert_eq!(p.fields.activated_date, field_ref(&sc, "Activated Date"));
    assert_eq!(p.fields.closed_date, field_ref(&sc, "Closed Date"));
    assert_eq!(p.fields.target_date, field_ref(&sc, "Target Date"));
    assert_eq!(p.fields.backlog_rank, field_ref(&sc, "Stack Rank"));
    assert_eq!(p.fields.blocked_reason, None);
    assert_eq!(p.fields.external_owner, None);
    // The stock Yes/No Blocked field: listed and used by level types (`types` in the scenario).
    assert_eq!(p.fields.blocked_flag, field_ref(&sc, "Blocked"));
    assert!(p.blocked_states.is_empty() && p.dependency_types.is_empty());

    // Of the dependency-topology pairs, only the one the items use: its forward end
    // ("Successor") is stored on the predecessor. The others are named in a note.
    let links = sc["process"]["linkTypes"].as_array().unwrap();
    let fwd = links
        .iter()
        .find(|l| l["topology"] == "dependency" && l["name"] == "Successor")
        .unwrap();
    assert_eq!(
        p.links.dependencies,
        vec![DependencyLink {
            forward: s(&fwd["referenceName"]).into(),
            reverse: s(&fwd["reverse"]).into(),
        }],
        "dependency links"
    );
    let unused: Vec<&str> = links
        .iter()
        .filter(|l| {
            l["topology"] == "dependency" && l != &fwd && l["reverse"] != fwd["referenceName"]
        })
        .filter(|l| s(&l["referenceName"]).ends_with("-Forward"))
        .map(|l| s(&l["referenceName"]))
        .collect();
    assert_eq!(unused.len(), 4, "{unused:?}");
    assert!(
        d.notes.iter().any(|n| n.message.contains("left out")
            && unused.iter().all(|u| n.message.contains(u))),
        "a note names the unused dependency link types"
    );

    assert!(!d.notes.is_empty(), "notes");
    for n in &d.notes {
        println!("note {:?}: {}", n.severity, n.message);
    }
    assert!(
        d.notes.iter().any(
            |n| n.severity == NoteSeverity::Info && n.message.contains("backlog configuration")
        ),
        "a note says where the levels came from"
    );
}

/// Reference name of the scenario field with this display name.
fn field_ref(sc: &Value, name: &str) -> Option<String> {
    sc["process"]["fields"]
        .as_array()
        .unwrap()
        .iter()
        .find(|f| f["name"] == name)
        .map(|f| s(&f["referenceName"]).to_string())
}

fn key_ids(sc: &Value) -> BTreeMap<String, u32> {
    sc["items"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(i, it)| (s(&it["key"]).to_string(), i as u32 + 1))
        .collect()
}

fn check_snapshot(
    snap: &adomap_app::domain::work_item::Snapshot,
    profile: &Profile,
    with_deps: bool,
) {
    assert!(snap.warnings.is_empty(), "warnings: {:?}", snap.warnings);
    check_snapshot_of(snap, profile, with_deps, None);
}

/// Whether the scenario item `it` is in one of `team`'s areas (`UNDER` with children, `=`
/// without). Items without `area` sit in the project root.
fn in_team_areas(sc: &Value, team: &Value, it: &Value) -> bool {
    let area = it["area"].as_str().unwrap_or(s(&sc["project"]));
    team["areas"].as_array().unwrap().iter().any(|a| {
        let path = s(&a["path"]);
        area == path || (a["includeChildren"] == true && area.starts_with(&format!("{path}\\")))
    })
}

/// Keys of the scenario items a team's fetch selects: those in its areas, then their parents
/// up the hierarchy (fetched as context), as long as their type is on a level of `profile`.
fn team_keys(sc: &Value, team: &Value, profile: &Profile) -> std::collections::BTreeSet<String> {
    let items = sc["items"].as_array().unwrap();
    let mut keys: std::collections::BTreeSet<String> = items
        .iter()
        .filter(|it| in_team_areas(sc, team, it))
        .map(|it| s(&it["key"]).to_string())
        .collect();
    loop {
        let parents: Vec<String> = items
            .iter()
            .filter(|it| keys.contains(s(&it["key"])))
            .filter_map(|it| it["parent"].as_str())
            .filter(|p| !keys.contains(*p))
            .filter(|p| {
                let parent = items.iter().find(|it| it["key"] == *p).unwrap();
                profile.level_of(s(&parent["type"])).is_some()
            })
            .map(str::to_string)
            .collect();
        if parents.is_empty() {
            return keys;
        }
        keys.extend(parents);
    }
}

/// The scenario team with this name.
fn scenario_team(sc: &Value, name: &str) -> Value {
    sc["teams"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == name)
        .unwrap()
        .clone()
}

/// The snapshot holds the scenario's items, iterations and dependencies, or with `team` only
/// the items in its areas and their parents (`team_keys`), its sprints as the iterations, and
/// the links between those items. Warnings are not checked here.
fn check_snapshot_of(
    snap: &adomap_app::domain::work_item::Snapshot,
    profile: &Profile,
    with_deps: bool,
    team: Option<&Value>,
) {
    let sc = scenario();
    let ids = key_ids(&sc);
    let selected = team.map(|t| team_keys(&sc, t, profile));

    let visible =
        |t: &str| profile.level_of(t).is_some() && !profile.hidden_types.iter().any(|h| h == t);
    let expected: Vec<(u32, &Value)> = sc["items"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .filter(|(_, it)| {
            visible(s(&it["type"]))
                && !profile.hidden_states.iter().any(|h| h == s(&it["state"]))
                && selected.as_ref().is_none_or(|k| k.contains(s(&it["key"])))
        })
        .map(|(i, it)| (i as u32 + 1, it))
        .collect();
    let mut got: Vec<u32> = snap.items.iter().map(|i| i.id).collect();
    got.sort();
    assert_eq!(
        got,
        expected.iter().map(|(id, _)| *id).collect::<Vec<_>>(),
        "item ids"
    );

    for (id, it) in &expected {
        let w = snap.items.iter().find(|w| w.id == *id).unwrap();
        let key = s(&it["key"]);
        assert_eq!(w.title, s(&it["title"]), "{key}");
        assert_eq!(w.item_type, s(&it["type"]), "{key}");
        assert_eq!(w.state, s(&it["state"]), "{key}");
        assert_eq!(
            Some(w.state_category),
            profile.category_of(s(&it["type"]), s(&it["state"])),
            "{key}"
        );
        assert_eq!(
            w.parent,
            it["parent"].as_str().map(|p| ids[p]),
            "{key} parent"
        );
        assert_eq!(w.iteration, s(&it["iteration"]), "{key} iteration");
        assert_eq!(w.tags, strings(&it["tags"]), "{key} tags");
        assert_eq!(w.points, it["points"].as_f64(), "{key} points");
        assert_eq!(
            w.priority.map(u64::from),
            it["priority"].as_u64(),
            "{key} priority"
        );
        assert_eq!(
            w.assignee.as_deref(),
            it["assignee"].as_str(),
            "{key} assignee"
        );
        // Optional values: the scenario's value when the profile names the field, else none.
        let f = &profile.fields;
        let opt = |named: &Option<String>, k: &str| {
            named
                .as_ref()
                .and_then(|_| it.get(k))
                .and_then(Value::as_str)
                .map(str::to_string)
        };
        assert_eq!(
            w.blocked_reason,
            opt(&f.blocked_reason, "blockedReason"),
            "{key}"
        );
        assert_eq!(
            w.external_owner,
            opt(&f.external_owner, "externalOwner"),
            "{key}"
        );
        assert_eq!(
            w.blocked_flag,
            opt(&f.blocked_flag, "blocked").as_deref() == Some("Yes"),
            "{key} blocked flag"
        );
        assert_eq!(w.changed, opt(&f.changed_date, "changedDate"), "{key}");
        assert_eq!(
            w.state_changed,
            opt(&f.state_change_date, "stateChangeDate"),
            "{key}"
        );
        assert_eq!(w.closed, opt(&f.closed_date, "closedDate"), "{key}");
        assert_eq!(w.target, opt(&f.target_date, "targetDate"), "{key}");
        assert_eq!(
            w.rank,
            f.backlog_rank.as_ref().and_then(|_| it["rank"].as_f64()),
            "{key} rank"
        );
        assert!(
            w.url.ends_with(&format!("/_workitems/edit/{id}")),
            "{}",
            w.url
        );
    }

    let iterations: Vec<(String, String, Option<String>, Option<String>)> = snap
        .iterations
        .iter()
        .map(|i| {
            (
                i.path.clone(),
                i.name.clone(),
                i.start.clone(),
                i.finish.clone(),
            )
        })
        .collect();
    // The team's sprints in its order, else every iteration.
    let all = sc["iterations"].as_array().unwrap();
    let chosen: Vec<&Value> = match team {
        None => all.iter().collect(),
        Some(t) => t["iterations"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| all.iter().find(|i| i["path"] == *p).unwrap())
            .collect(),
    };
    let expected_iterations: Vec<(String, String, Option<String>, Option<String>)> = chosen
        .into_iter()
        .map(|i| {
            let path = s(&i["path"]).to_string();
            let name = path.rsplit('\\').next().unwrap().to_string();
            (
                path,
                name,
                i["start"].as_str().map(str::to_string),
                i["finish"].as_str().map(str::to_string),
            )
        })
        .collect();
    assert_eq!(iterations, expected_iterations, "iterations");

    let mut deps = snap.dependencies.clone();
    deps.sort_by_key(|d| (d.predecessor, d.successor));
    // Links between two fetched items only.
    let fetched = |id: &u32| expected.iter().any(|(e, _)| e == id);
    let mut expected_deps: Vec<Dependency> = if with_deps {
        sc["dependencies"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| Dependency {
                predecessor: ids[s(&d["predecessor"])],
                successor: ids[s(&d["successor"])],
            })
            .filter(|d| fetched(&d.predecessor) && fetched(&d.successor))
            .collect()
    } else {
        Vec::new()
    };
    expected_deps.sort_by_key(|d| (d.predecessor, d.successor));
    assert_eq!(deps, expected_deps, "dependencies");
}

/// Every request is a GET, or a POST to exactly the project's WIQL or batch endpoint.
fn check_read_only(mock: &MockServer) {
    let sc = scenario();
    let project_root = format!("/{}/{}/_apis/wit/", s(&sc["collection"]), s(&sc["project"]));
    let allowed_posts = [
        format!("{project_root}wiql"),
        format!("{project_root}workitemsbatch"),
    ];
    let requests = mock.requests();
    assert!(!requests.is_empty());
    for r in &requests {
        let path = r.path_and_query.split('?').next().unwrap();
        let ok =
            r.method == "GET" || (r.method == "POST" && allowed_posts.iter().any(|p| p == path));
        assert!(ok, "{} {}", r.method, r.path_and_query);
    }
    assert!(requests.iter().any(|r| r.method == "POST"));
}

#[tokio::test(flavor = "multi_thread")]
async fn plain_http_detect_then_fetch_is_read_only() {
    let mock = mock(Options::default()).await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let d = detect(&settings, auth.as_ref()).await;
    check_detection(&d);
    // The user names the custom fields, as in the profile editor.
    let sc = scenario();
    let mut profile = d.profile.clone();
    profile.fields.blocked_reason = field_ref(&sc, "Blocked Reason");
    profile.fields.external_owner = field_ref(&sc, "External Owner");
    assert!(profile.fields.blocked_reason.is_some() && profile.fields.external_owner.is_some());
    let snap = AzureDevOpsSource
        .fetch_all(
            &settings,
            &profile,
            &ProjectOverlay::default(),
            auth.as_ref(),
        )
        .await
        .unwrap_or_else(|e| panic!("fetch: {e}"));
    check_snapshot(&snap, &profile, true);
    assert!(snap.items.iter().any(|i| i.blocked_reason.is_some()));
    assert!(snap.items.iter().any(|i| i.external_owner.is_some()));
    assert!(snap.items.iter().any(|i| i.closed.is_some()));
    check_read_only(&mock);
}

#[tokio::test(flavor = "multi_thread")]
async fn lane_teams_come_in_one_fetch() {
    let mock = mock(Options::default()).await;
    let project = settings(&mock);
    let auth = pat_auth(&project, PAT);
    let profile = detect(&project, auth.as_ref()).await.profile;
    let sc = scenario();
    let ids = key_ids(&sc);
    let visible =
        |t: &str| profile.level_of(t).is_some() && !profile.hidden_types.iter().any(|h| h == t);
    let fetch = |target: Target| {
        let (profile, auth) = (profile.clone(), auth.as_ref());
        async move {
            AzureDevOpsSource
                .fetch_all(&target, &profile, &ProjectOverlay::default(), auth)
                .await
                .unwrap_or_else(|e| panic!("fetch: {e}"))
        }
    };
    // The keys of the scenario items a team's query returns: in its areas, of a fetched type.
    let members = |name: &str| -> Vec<u32> {
        let team = scenario_team(&sc, name);
        let mut v: Vec<u32> = sc["items"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|it| visible(s(&it["type"])) && in_team_areas(&sc, &team, it))
            .map(|it| ids[s(&it["key"])])
            .collect();
        v.sort_unstable();
        v
    };
    let with_team = |snap: &adomap_app::domain::work_item::Snapshot, name: &str| -> Vec<u32> {
        let mut v: Vec<u32> = snap
            .items
            .iter()
            .filter(|i| i.teams.iter().any(|t| t == name))
            .map(|i| i.id)
            .collect();
        v.sort_unstable();
        v
    };
    let sprints = |name: &str| -> Vec<String> { strings(&scenario_team(&sc, name)["iterations"]) };
    let lane_paths =
        |snap: &adomap_app::domain::work_item::Snapshot| -> Vec<(String, Vec<String>)> {
            snap.teams
                .iter()
                .map(|l| {
                    assert_eq!(l.project, s(&sc["project"]));
                    (
                        l.team.clone(),
                        l.iterations.iter().map(|i| i.path.clone()).collect(),
                    )
                })
                .collect()
        };

    // Atlas Data, plus Atlas Platform (its own three-week sprints) as a lane.
    let (data, platform) = ("Atlas Data", "Atlas Platform");
    let start = mock.requests().len();
    let snap = fetch(Target {
        team: data.into(),
        lane_teams: vec![platform.into()],
        ..project.clone()
    })
    .await;
    assert!(snap.warnings.is_empty(), "warnings: {:?}", snap.warnings);
    assert_eq!(
        lane_paths(&snap),
        vec![
            (data.to_string(), sprints(data)),
            (platform.to_string(), sprints(platform)),
        ]
    );
    // The primary team's sprints stay the columns.
    let columns: Vec<String> = snap.iterations.iter().map(|i| i.path.clone()).collect();
    assert_eq!(columns, sprints(data));
    assert_eq!(with_team(&snap, data), members(data));
    assert_eq!(with_team(&snap, platform), members(platform));
    // A parent outside both teams' areas came as context, with no team.
    let e1 = snap.items.iter().find(|i| i.id == ids["E1"]).unwrap();
    assert!(e1.teams.is_empty());
    // S42 (Platform) before F6 (Data) links the two lanes; S43 and S44 wait on nothing here
    // but come before items of an unselected team: outside dependencies, ids only.
    let dep = |p: &str, q: &str| Dependency {
        predecessor: ids[p],
        successor: ids[q],
    };
    assert!(snap.dependencies.contains(&dep("S42", "F6")));
    let mut outside = snap.outside_dependencies.clone();
    outside.sort_by_key(|d| (d.predecessor, d.successor));
    assert_eq!(outside, vec![dep("S43", "S37"), dep("S44", "S39")]);
    // Per team: its area paths and its sprints; the calendar of the primary team only. One
    // WIQL query each, then the union in one batch (and the context parents).
    let log: Vec<_> = mock.requests()[start..].to_vec();
    let team_gets = |name: &str| -> Vec<String> {
        let prefix = format!(
            "/{}/{}/{}/_apis/",
            s(&sc["collection"]),
            s(&sc["project"]),
            name.replace(' ', "%20")
        );
        log.iter()
            .filter(|r| r.path_and_query.starts_with(&prefix))
            .map(|r| {
                let path = r.path_and_query.split('?').next().unwrap();
                path[prefix.len()..].to_string()
            })
            .collect()
    };
    assert_eq!(
        team_gets(data),
        [
            "work/teamsettings/teamfieldvalues",
            "work/teamsettings/iterations",
            "work/teamsettings",
        ]
    );
    assert_eq!(
        team_gets(platform),
        [
            "work/teamsettings/teamfieldvalues",
            "work/teamsettings/iterations",
        ]
    );
    let posts = |end: &str| {
        log.iter()
            .filter(|r| r.method == "POST" && r.path_and_query.contains(end))
            .count()
    };
    assert_eq!(posts("/wiql"), 2);
    assert!(posts("/workitemsbatch") >= 2, "the union, then the parents");

    // The whole project with both teams as lanes: every item, the teams' members marked, and
    // items in no selected team (the "Other" lane) unmarked.
    let all = fetch(Target {
        lane_teams: vec![data.into(), platform.into()],
        ..project.clone()
    })
    .await;
    assert!(all.warnings.is_empty(), "warnings: {:?}", all.warnings);
    check_snapshot_of(&all, &profile, true, None);
    assert_eq!(
        lane_paths(&all),
        vec![
            (data.to_string(), sprints(data)),
            (platform.to_string(), sprints(platform)),
        ]
    );
    assert_eq!(with_team(&all, data), members(data));
    assert_eq!(with_team(&all, platform), members(platform));
    assert!(all.items.iter().any(|i| i.teams.is_empty()));
    assert!(all.outside_dependencies.is_empty());
    check_read_only(&mock);
}

#[tokio::test(flavor = "multi_thread")]
async fn team_scoped_fetch_and_fallback() {
    let mock = mock(Options::default()).await;
    let default_team = settings(&mock);
    let auth = pat_auth(&default_team, PAT);
    let profile = detect(&default_team, auth.as_ref()).await.profile;
    let sc = scenario();
    let fetch = |target: Target| {
        let (profile, auth) = (profile.clone(), auth.as_ref());
        async move {
            AzureDevOpsSource
                .fetch_all(&target, &profile, &ProjectOverlay::default(), auth)
                .await
                .unwrap_or_else(|e| panic!("fetch: {e}"))
        }
    };
    let team_requests = |prefix: &str| {
        mock.requests()
            .iter()
            .filter(|r| r.path_and_query.starts_with(prefix))
            .map(|r| r.path_and_query.split('?').next().unwrap().to_string())
            .collect::<Vec<_>>()
    };
    let project_path = format!("/{}/{}", s(&sc["collection"]), s(&sc["project"]));
    let settings_of = |team: &str| format!("{project_path}/{team}/_apis/work/teamsettings/");

    // No team: the whole project, the default team's working days (`work/teamsettings`
    // without a team segment), no team days off, and for the forecasts each team's area paths
    // and sprints only.
    let all = fetch(default_team.clone()).await;
    check_snapshot(&all, &profile, true);
    assert!(team_requests(&format!("{project_path}/"))
        .iter()
        .filter(|r| r.contains("/work/teamsettings/"))
        .all(|r| r.ends_with("/work/teamsettings/teamfieldvalues")
            || r.ends_with("/work/teamsettings/iterations")));
    assert!(all.default_team.is_some());
    assert_eq!(
        all.forecast_teams.len(),
        sc["teams"].as_array().unwrap().len()
    );
    assert_eq!(
        team_requests(&format!("{project_path}/_apis/work/teamsettings")),
        vec![format!("{project_path}/_apis/work/teamsettings")]
    );
    let working = |team: &Value| -> Vec<String> {
        team["workingDays"]
            .as_array()
            .unwrap()
            .iter()
            .map(|d| s(d).to_string())
            .collect()
    };
    let calendar = all
        .calendar
        .as_ref()
        .expect("the default team's working days");
    let names: Vec<String> = calendar
        .working_days
        .iter()
        .map(|d| d.name().to_string())
        .collect();
    assert_eq!(names, working(&sc["teams"][0]));
    assert!(calendar.days_off.is_empty());

    // The default team by name: its areas cover every item; its sprints are its own (the
    // project also holds another team's iterations).
    let first = s(&sc["teams"][0]["name"]).to_string();
    assert_eq!(first, s(&sc["team"]));
    let snap = fetch(Target {
        team: first.clone(),
        ..default_team.clone()
    })
    .await;
    assert!(snap.warnings.is_empty(), "warnings: {:?}", snap.warnings);
    check_snapshot_of(&snap, &profile, true, Some(&sc["teams"][0]));
    assert_eq!(snap.items.len(), all.items.len());
    // Areas, sprints, and the team days off of each of its sprints with dates.
    let iterations = sc["iterations"].as_array().unwrap();
    let dated = sc["teams"][0]["iterations"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|p| {
            iterations
                .iter()
                .any(|i| i["path"] == **p && !i["start"].is_null())
        })
        .count();
    // Plus the area paths and sprints the whole-project fetch above read for the forecasts.
    let requests = team_requests(&settings_of(&first.replace(' ', "%20")));
    assert_eq!(requests.len(), 2 + 2 + dated, "{requests:?}");
    let calendar = snap.calendar.as_ref().expect("the team's calendar");
    let off = &sc["teams"][0]["daysOff"][0];
    assert_eq!(calendar.days_off.len(), 1);
    assert_eq!(
        (
            calendar.days_off[0].start.as_str(),
            calendar.days_off[0].end.as_str()
        ),
        (s(&off["start"]), s(&off["end"]))
    );

    // Another team: its areas (and their items' parents) and its sprints only.
    let name = s(&sc["teams"][1]["name"]).to_string();
    let team = scenario_team(&sc, &name);
    let snap = fetch(Target {
        team: name.clone(),
        ..default_team.clone()
    })
    .await;
    assert!(snap.warnings.is_empty(), "warnings: {:?}", snap.warnings);
    check_snapshot_of(&snap, &profile, true, Some(&team));
    assert!(!snap.items.is_empty() && snap.items.len() < all.items.len());
    // A parent outside the team's areas came as context.
    let keys = key_ids(&sc);
    let outside = sc["items"].as_array().unwrap().iter().find(|it| {
        snap.items.iter().any(|w| w.id == keys[s(&it["key"])]) && !in_team_areas(&sc, &team, it)
    });
    assert!(outside.is_some(), "no parent outside the team's areas");
    assert!(snap.iterations.len() < all.iterations.len());
    // The scenario gives this team no working days: no calendar, no days off read.
    assert_eq!(snap.calendar, None);
    // The same two requests the whole-project fetch made for the forecasts, then its own.
    let encoded = name.replace(' ', "%20");
    let pair = vec![
        format!("{}teamfieldvalues", settings_of(&encoded)),
        format!("{}iterations", settings_of(&encoded)),
    ];
    assert_eq!(
        team_requests(&settings_of(&encoded)),
        [pair.clone(), pair].concat()
    );

    // A team the server does not know (404): the project scope, with a warning for each part
    // (areas, sprints, working days).
    let snap = fetch(Target {
        team: "No Such Team".into(),
        ..default_team.clone()
    })
    .await;
    assert_eq!(snap.warnings.len(), 3, "warnings: {:?}", snap.warnings);
    assert_eq!(snap.calendar, None);
    assert!(snap
        .warnings
        .iter()
        .all(|w| w.contains("team No Such Team")));
    check_snapshot_of(&snap, &profile, true, None);
    check_read_only(&mock);
}

#[tokio::test(flavor = "multi_thread")]
async fn tls_with_the_ca_file_and_without_it() {
    let mock = mock(Options {
        tls: true,
        ..Options::default()
    })
    .await;
    let dir = tempfile::tempdir().unwrap();
    let ca = dir.path().join("ca.pem");
    std::fs::write(&ca, mock.ca_pem.as_ref().unwrap()).unwrap();
    let plain = settings(&mock);
    let with_ca = Target {
        connection: Connection {
            ca_cert_path: ca.to_string_lossy().into_owned(),
            ..plain.connection.clone()
        },
        ..plain
    };
    assert!(!with_ca.connection.allow_http);
    let auth = pat_auth(&with_ca, PAT);
    let d = detect(&with_ca, auth.as_ref()).await;
    check_detection(&d);
    let snap = AzureDevOpsSource
        .fetch_all(
            &with_ca,
            &d.profile,
            &ProjectOverlay::default(),
            auth.as_ref(),
        )
        .await
        .unwrap_or_else(|e| panic!("fetch: {e}"));
    check_snapshot(&snap, &d.profile, true);
    check_read_only(&mock);

    let without_ca = settings(&mock);
    let err = AzureDevOpsSource
        .fetch_all(
            &without_ca,
            &d.profile,
            &ProjectOverlay::default(),
            auth.as_ref(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Tls, "{}", err.message);
    let err = AzureDevOpsSource
        .detect(&without_ca, auth.as_ref(), &BuiltinPresets.presets())
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Tls, "{}", err.message);
}

#[tokio::test(flavor = "multi_thread")]
async fn wrong_pat_is_an_auth_error() {
    let mock = mock(Options::default()).await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, "not-the-synthetic-pat");
    let err = AzureDevOpsSource
        .detect(&settings, auth.as_ref(), &BuiltinPresets.presets())
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Auth, "{}", err.message);
    assert!(!err.message.contains("not-the-synthetic-pat"));

    // Fetch with a valid profile fails the same way.
    let good = pat_auth(&settings, PAT);
    let profile = detect(&settings, good.as_ref()).await.profile;
    let err = AzureDevOpsSource
        .fetch_all(
            &settings,
            &profile,
            &ProjectOverlay::default(),
            auth.as_ref(),
        )
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Auth, "{}", err.message);
}

#[tokio::test(flavor = "multi_thread")]
async fn api_version_probe_steps_down() {
    // A server whose latest version is 7.1, in preview: plain 7.1 is refused with the
    // preview error, as the 25H2 VM refuses plain 7.2.
    let mock = mock(Options {
        max_api_version: "7.1".into(),
        ..Options::default()
    })
    .await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let d = detect(&settings, auth.as_ref()).await;
    check_detection(&d);
    let snap = AzureDevOpsSource
        .fetch_all(
            &settings,
            &d.profile,
            &ProjectOverlay::default(),
            auth.as_ref(),
        )
        .await
        .unwrap_or_else(|e| panic!("fetch: {e}"));
    check_snapshot(&snap, &d.profile, true);
    let versions: Vec<String> = mock
        .requests()
        .iter()
        .map(|r| {
            r.path_and_query
                .rsplit("api-version=")
                .next()
                .unwrap()
                .to_string()
        })
        .collect();
    // One rejected 7.1 per transport (detect, then fetch), everything else on 7.0.
    assert_eq!(
        versions.iter().filter(|v| *v == "7.1").count(),
        2,
        "{versions:?}"
    );
    assert!(
        versions.iter().all(|v| v == "7.1" || v == "7.0"),
        "{versions:?}"
    );
    check_read_only(&mock);
}

#[tokio::test(flavor = "multi_thread")]
async fn without_dependencies_the_snapshot_has_none() {
    let mock = mock(Options {
        without_dependencies: true,
        ..Options::default()
    })
    .await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let d = detect(&settings, auth.as_ref()).await;
    // No dependency links in the data: no dependency link type is detected.
    assert!(d.profile.links.dependencies.is_empty());
    assert!(d.notes.iter().any(|n| n
        .message
        .starts_with("No dependency links between items on the levels")));
    let snap = AzureDevOpsSource
        .fetch_all(
            &settings,
            &d.profile,
            &ProjectOverlay::default(),
            auth.as_ref(),
        )
        .await
        .unwrap_or_else(|e| panic!("fetch: {e}"));
    assert!(snap.dependencies.is_empty());
    check_snapshot(&snap, &d.profile, false);
}

#[tokio::test(flavor = "multi_thread")]
async fn projects_with_their_process_and_teams() {
    let mock = mock(Options::default()).await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let sc = scenario();
    let process_id = |name: &str| -> String {
        let p = std::iter::once(&sc["process"])
            .chain(sc["otherProcesses"].as_array().unwrap())
            .find(|p| s(&p["name"]) == name)
            .unwrap();
        s(&p["id"]).to_lowercase()
    };
    let mut expected = vec![(
        s(&sc["project"]).to_string(),
        process_id(s(&sc["process"]["name"])),
    )];
    for p in sc["otherProjects"].as_array().unwrap() {
        expected.push((s(&p["name"]).into(), process_id(s(&p["process"]))));
    }
    expected.sort();

    let projects = AzureDevOpsSource
        .list_projects(&settings.connection, auth.as_ref())
        .await
        .unwrap_or_else(|e| panic!("list_projects: {e}"));
    let got: Vec<(String, String)> = projects
        .iter()
        .map(|p| (p.name.clone(), p.process_template_id.clone()))
        .collect();
    assert_eq!(got, expected);
    assert!(projects.len() >= 3);
    for p in &projects {
        assert_eq!(p.id, p.id.to_lowercase());
        assert!(!p.process_name.is_empty(), "{}", p.name);
    }

    // The teams of a project with a second team: the default one is marked.
    let other = sc["otherProjects"]
        .as_array()
        .unwrap()
        .iter()
        .find(|p| p.get("otherTeams").is_some())
        .unwrap();
    let id = &projects
        .iter()
        .find(|p| p.name == s(&other["name"]))
        .unwrap()
        .id;
    let teams = AzureDevOpsSource
        .list_teams(&settings.connection, id, auth.as_ref())
        .await
        .unwrap_or_else(|e| panic!("list_teams: {e}"));
    let mut expected_teams: Vec<(String, bool)> = strings(&other["otherTeams"])
        .into_iter()
        .map(|t| (t, false))
        .collect();
    expected_teams.push((s(&other["team"]).into(), true));
    expected_teams.sort();
    let got: Vec<(String, bool)> = teams
        .iter()
        .map(|t| (t.name.clone(), t.is_default))
        .collect();
    assert_eq!(got, expected_teams);
    // A missing project: the server answers its teams with a 400, the app says not found.
    let missing = AzureDevOpsSource
        .list_teams(
            &settings.connection,
            "00000000-0000-4000-8000-0000000000ff",
            auth.as_ref(),
        )
        .await
        .unwrap_err();
    assert_eq!(missing.code, ErrorCode::NotFound, "{missing}");
    assert!(mock.requests().iter().all(|r| r.method == "GET"));
}

/// Tokens in memory: the e2e tests never touch the OS keyring.
#[derive(Default)]
struct MemSecrets(std::sync::Mutex<std::collections::HashMap<String, String>>);

impl SecretStore for MemSecrets {
    fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
        Ok(self.0.lock().unwrap().get(key).map(Secret::new))
    }
    fn set(&self, key: &str, token: &str) -> Result<(), AppError> {
        self.0.lock().unwrap().insert(key.into(), token.into());
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<(), AppError> {
        self.0.lock().unwrap().remove(key);
        Ok(())
    }
}

/// Settings with `name` added in front, typed in by name (no GUID, no process yet) and active.
fn with_project(settings: Settings, name: &str) -> SettingsForm {
    let mut settings = settings;
    settings.projects.insert(
        0,
        ProjectEntry {
            id: String::new(),
            name: name.into(),
            team: String::new(),
            lane_teams: Vec::new(),
            profile_id: None,
            process_template_id: String::new(),
            overlay: ProjectOverlay::default(),
        },
    );
    settings.active_project = None;
    SettingsForm {
        settings,
        token: String::new(),
    }
}

type DesktopApp =
    AppService<AzureDevOpsSource, DefaultAuthFactory, MemSecrets, FileStore, BuiltinPresets>;

/// The desktop app's use cases on files in `dir`, with the scenario's project typed in by name
/// (no GUID, no process yet) and the PAT saved.
fn desktop_app(mock: &MockServer, dir: &std::path::Path) -> DesktopApp {
    let app = AppService::new(
        AzureDevOpsSource,
        DefaultAuthFactory,
        MemSecrets::default(),
        FileStore::new(dir.to_path_buf()),
        BuiltinPresets,
    );
    let first = Settings {
        connection: settings(mock).connection,
        ..Settings::default()
    };
    let mut form = with_project(first, s(&scenario()["project"]));
    form.token = PAT.into();
    app.save_settings(form).unwrap();
    app
}

#[tokio::test(flavor = "multi_thread")]
async fn projects_on_one_process_share_its_profile() {
    let mock = mock(Options::default()).await;
    let sc = scenario();
    let dir = tempfile::tempdir().unwrap();
    let app = desktop_app(&mock, dir.path());
    let state = app.load_state();
    assert!(is_provisional_id(
        &state.settings.unwrap().active().unwrap().id
    ));

    // Detection learns the project's GUID and process; the saved profile is that process's.
    let detected = app.detect_profile().await.unwrap();
    let snap = app.save_profile(detected.profile, None, None).unwrap();
    let settings_now = snap.settings.unwrap();
    let atlas = settings_now.active().unwrap().clone();
    assert!(!is_provisional_id(&atlas.id));
    let agile = s(&sc["process"]["id"]).to_lowercase();
    assert_eq!(atlas.process_template_id, agile);
    let shared = snap.profile.unwrap();
    assert_eq!(shared.process_template_id, agile);
    app.refresh().await.unwrap();

    // A second project on the same process: once its process is learnt, it shares the profile.
    let borealis = s(&sc["otherProjects"][0]["name"]);
    let snap = app
        .save_settings(with_project(settings_now.clone(), borealis))
        .unwrap();
    assert_eq!(snap.profile_source, Some(ProfileSource::CollectionDefault));
    // The mock serves work items of its first project only: the fetch fails, the lookup stays.
    let _ = app.refresh().await;
    let snap = app.load_state();
    assert_eq!(snap.profile.as_ref().unwrap().id, shared.id);
    assert_eq!(snap.profile_source, Some(ProfileSource::ProcessDefault));
    let shared_by = &snap
        .profiles
        .iter()
        .find(|p| p.id == shared.id)
        .unwrap()
        .projects;
    assert_eq!(shared_by.len(), 2);

    // A project on another process falls back to the collection default.
    let cygnus = s(&sc["otherProjects"][1]["name"]);
    app.save_settings(with_project(snap.settings.unwrap(), cygnus))
        .unwrap();
    let _ = app.refresh().await;
    let snap = app.load_state();
    let entry = snap.settings.as_ref().unwrap().active().unwrap();
    assert!(!is_provisional_id(&entry.id));
    assert!(!entry.process_template_id.is_empty());
    assert_ne!(entry.process_template_id, agile);
    assert_eq!(snap.profile_source, Some(ProfileSource::CollectionDefault));
    assert!(mock
        .requests()
        .iter()
        .all(|r| r.method != "PATCH" && r.method != "PUT" && r.method != "DELETE"));
}

/// The scenario item `key` in `snap.items`, if there.
fn history_item<'a>(
    snap: &'a HistorySnapshot,
    ids: &BTreeMap<String, u32>,
    key: &str,
) -> Option<&'a HistoryItem> {
    snap.items.iter().find(|i| i.id == ids[key])
}

/// Midnight UTC at the end of each of the 11 days of Sprint 8, as written (`fixed_dates`).
fn sprint_8_days() -> Vec<String> {
    (14..=24)
        .map(|d| format!("2026-04-{d:02}T00:00:00Z"))
        .collect()
}

#[tokio::test(flavor = "multi_thread")]
async fn sprint_history_follows_the_revisions() {
    let mock = mock(Options::default()).await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let profile = detect(&settings, auth.as_ref()).await.profile;
    let sc = scenario();
    let ids = key_ids(&sc);
    let overlay = ProjectOverlay::default();
    let history = |request: HistoryRequest| {
        let (settings, profile, overlay, auth) = (&settings, &profile, &overlay, auth.as_ref());
        async move {
            AzureDevOpsSource
                .fetch_history(settings, profile, overlay, &request, auth)
                .await
                .unwrap_or_else(|e| panic!("history: {e}"))
        }
    };
    let result = history(HistoryRequest {
        instants: sprint_8_days(),
        iteration: Some(r"Atlas\Sprint 8".into()),
    })
    .await;
    assert!(result.warnings.is_empty(), "{:?}", result.warnings);
    assert!(result.future.is_empty());
    let at = &result.snapshots;
    assert_eq!(at.len(), 11);
    assert!(at.iter().all(|s| s.past));
    // Day `day` of the sprint (1-based), at its end.
    let item = |day: usize, key: &str| history_item(&at[day - 1], &ids, key);
    let points = |day: usize, key: &str| item(day, key).and_then(|i| i.points);
    let state = |day: usize, key: &str| item(day, key).map(|i| i.state.as_str());
    // Re-estimated 3 to 5 on day 2.
    assert_eq!((points(1, "S32"), points(2, "S32")), (Some(3.0), Some(5.0)));
    // S33 blocked on day 2 by the new S34, unblocked when S34 closed on day 4.
    assert_eq!(state(1, "S33"), Some("Active"));
    assert!(item(1, "S34").is_none(), "S34 does not exist on day 1");
    let blocker = Dependency {
        predecessor: ids["S34"],
        successor: ids["S33"],
    };
    let flag = |day: usize, key: &str| item(day, key).map(|i| i.blocked_flag);
    assert_eq!(flag(1, "S33"), Some(false));
    for day in 2..=3 {
        assert_eq!(state(day, "S33"), Some("Blocked"), "day {day}");
        assert_eq!(state(day, "S34"), Some("Blocked"), "day {day}");
        // The Blocked field said Yes while blocked.
        assert_eq!(
            (flag(day, "S33"), flag(day, "S34")),
            (Some(true), Some(true))
        );
        assert!(at[day - 1].dependencies.contains(&blocker), "day {day}");
    }
    assert_eq!(flag(4, "S33"), Some(false));
    assert_eq!(
        (state(4, "S33"), state(4, "S34")),
        (Some("Active"), Some("Completed"))
    );
    assert_eq!(
        item(4, "S34").unwrap().state_category,
        StateCategory::Completed
    );
    // S36 added on day 3; S37 moved in on day 4; S41 moved out on day 2.
    assert!(item(2, "S36").is_none());
    assert_eq!(
        (state(3, "S36"), points(3, "S36")),
        (Some("New"), Some(2.0))
    );
    assert!(item(3, "S37").is_none());
    assert_eq!(item(4, "S37").unwrap().iteration, r"Atlas\Sprint 8");
    assert!(item(1, "S41").is_some());
    assert!(item(2, "S41").is_none());
    // S31 done on day 3; S33 done on 04-20 (day 8 ends on 04-21).
    assert_eq!(
        (state(2, "S31"), state(3, "S31")),
        (Some("Active"), Some("Completed"))
    );
    assert_eq!(
        (state(7, "S33"), state(8, "S33")),
        (Some("Active"), Some("Completed"))
    );
    // Inside one sprint, the only predecessors outside it are the other team's: S44 before
    // S39, and S43 before S37 once S37 moved in (day 4). The parent link is read.
    let outside_of = |day: usize| -> Vec<u32> {
        let mut v: Vec<u32> = at[day - 1].predecessors.iter().map(|i| i.id).collect();
        v.sort_unstable();
        v
    };
    assert_eq!(outside_of(3), vec![ids["S44"]]);
    assert_eq!(outside_of(4), vec![ids["S43"], ids["S44"]]);
    let parent = s(&sc["items"][ids["S31"] as usize - 1]["parent"]);
    assert_eq!(item(1, "S31").unwrap().parent, Some(ids[parent]));

    // Sprint 4: S10 waits on S17 and F6 on F5, both in Sprint 3, and F6 on S42 (the other
    // team's Platform 2): predecessors outside the sprint.
    let result = history(HistoryRequest {
        instants: vec!["2026-02-20T00:00:00Z".into()],
        iteration: Some(r"Atlas\Sprint 4".into()),
    })
    .await;
    let snap = &result.snapshots[0];
    assert!(history_item(snap, &ids, "S10").is_some());
    let mut outside: Vec<u32> = snap.predecessors.iter().map(|i| i.id).collect();
    outside.sort_unstable();
    assert_eq!(outside, vec![ids["F5"], ids["S17"], ids["S42"]]);
    assert!(snap.dependencies.contains(&Dependency {
        predecessor: ids["S17"],
        successor: ids["S10"],
    }));

    // A future instant is set apart, not asked for.
    let before = mock.requests().len();
    let result = history(HistoryRequest {
        instants: vec!["2999-01-01T00:00:00.000Z".into()],
        iteration: None,
    })
    .await;
    assert_eq!(result.future, vec!["2999-01-01T00:00:00Z".to_string()]);
    assert!(result.snapshots.is_empty());
    assert_eq!(mock.requests().len(), before);
    check_read_only(&mock);
}

#[tokio::test(flavor = "multi_thread")]
async fn history_is_kept_with_the_project_cache() {
    let mock = mock(Options::default()).await;
    let dir = tempfile::tempdir().unwrap();
    let app = desktop_app(&mock, dir.path());
    let detected = app.detect_profile().await.unwrap();
    app.save_profile(detected.profile, None, None).unwrap();
    app.refresh().await.unwrap();
    let posts = || {
        mock.requests()
            .iter()
            .filter(|r| r.method == "POST")
            .count()
    };

    let mut instants = sprint_8_days();
    let request = HistoryRequest {
        instants: instants.clone(),
        iteration: Some(r"Atlas\Sprint 8".into()),
    };
    let fetched = app.history(request.clone()).await.unwrap();
    assert_eq!(fetched.snapshots.len(), 11);
    // Past snapshots come from the cache, across a refresh too: no request.
    let before = posts();
    assert_eq!(app.history(request.clone()).await.unwrap(), fetched);
    assert_eq!(posts(), before);
    app.refresh().await.unwrap();
    let refreshed = posts();
    assert_eq!(app.history(request.clone()).await.unwrap(), fetched);
    assert_eq!(posts(), refreshed);
    // "Now" is never cached; the past ones still are. The order is the request's.
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs();
    let now = adomap_app::domain::history::instant_from_unix(secs);
    instants.insert(0, now.clone());
    let result = app
        .history(HistoryRequest {
            instants,
            iteration: request.iteration.clone(),
        })
        .await
        .unwrap();
    assert_eq!(result.snapshots[0].instant, now);
    assert!(!result.snapshots[0].past);
    assert_eq!(result.snapshots[1..], fetched.snapshots[..]);
    // One instant: one WIQL query, one batch, and one batch of the predecessors outside the
    // sprint (the other team's S43 and S44).
    assert_eq!(posts(), refreshed + 3);
    // Another iteration filter is another cache key.
    let other = HistoryRequest {
        iteration: Some(r"Atlas\Sprint 7".into()),
        ..request.clone()
    };
    assert_ne!(app.history(other).await.unwrap(), fetched);
    // Another team is another scope; switching back finds the project's past snapshots again.
    let pick = |team: &str| {
        let mut settings = app.load_state().settings.unwrap();
        settings.projects[0].team = team.into();
        let token = String::new();
        app.save_settings(SettingsForm { settings, token }).unwrap();
    };
    pick(s(&scenario()["teams"][1]["name"]));
    app.refresh().await.unwrap();
    let before = posts();
    let team = app.history(request.clone()).await.unwrap();
    assert!(posts() > before);
    pick("");
    app.refresh().await.unwrap();
    let before = posts();
    assert_eq!(app.history(request.clone()).await.unwrap(), fetched);
    assert_eq!(posts(), before);
    pick(s(&scenario()["teams"][1]["name"]));
    app.refresh().await.unwrap();
    let before = posts();
    assert_eq!(app.history(request.clone()).await.unwrap(), team);
    assert_eq!(posts(), before);
    pick("");
    app.refresh().await.unwrap();
    // A changed overlay drops the project's cache, history included.
    let overlay = ProjectOverlay {
        wiql_filter: "[System.Title] <> ''".into(),
        ..ProjectOverlay::default()
    };
    let profile = app.load_state().profile.unwrap();
    app.save_profile(profile, Some(overlay), None).unwrap();
    app.refresh().await.unwrap();
    let before = posts();
    app.history(request).await.unwrap();
    assert!(posts() > before);
}
