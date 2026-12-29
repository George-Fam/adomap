use std::collections::BTreeMap;

use adomap_app::domain::dto::SettingsForm;
use adomap_app::domain::error::{AppError, ErrorCode};
use adomap_app::domain::history::{HistoryItem, HistoryRequest, HistorySnapshot};
use adomap_app::domain::profile::{DependencyLink, Detection, NoteSeverity, Profile};
use adomap_app::domain::profile_rules::SaveScope;
use adomap_app::domain::secret::Secret;
use adomap_app::domain::settings::{
    is_provisional_id, Connection, ProfileSource, ProjectEntry, ProjectOverlay, Settings, Target,
};
use adomap_app::domain::work_item::{Dependency, StateCategory};
use adomap_app::infra::auth::DefaultAuthFactory;
use adomap_app::infra::azure_devops::http::HttpTransport;
use adomap_app::infra::azure_devops::AzureDevOpsSource;
use adomap_app::infra::file_store::FileStore;
use adomap_app::infra::secret_store::AskOnce;
use adomap_app::services::app_service::AppService;
use adomap_app::services::ports::{AuthFactory, Authenticator, AzureDevOpsClient, SecretStore};
use adomap_core::azure_devops::discovery::{field_names, project_info};
use adomap_core::azure_devops::process::{read_process, ProcessRead};
use adomap_core::domain::process::{ProcessShape, ProcessType};
use adomap_mock::{MockServer, Options, ProcessModel, SCENARIO};
use serde_json::{json, Value};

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
        .detect(settings, auth, &adomap_core::presets::builtin())
        .await
        .unwrap_or_else(|e| panic!("detect: {e}"))
}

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
    assert_eq!(p.fields.blocked_flag, field_ref(&sc, "Blocked"));
    assert!(p.blocked_states.is_empty() && p.dependency_types.is_empty());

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

fn in_team_areas(sc: &Value, team: &Value, it: &Value) -> bool {
    let area = it["area"].as_str().unwrap_or(s(&sc["project"]));
    team["areas"].as_array().unwrap().iter().any(|a| {
        let path = s(&a["path"]);
        area == path || (a["includeChildren"] == true && area.starts_with(&format!("{path}\\")))
    })
}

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

fn scenario_team(sc: &Value, name: &str) -> Value {
    sc["teams"]
        .as_array()
        .unwrap()
        .iter()
        .find(|t| t["name"] == name)
        .unwrap()
        .clone()
}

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
    let columns: Vec<String> = snap.iterations.iter().map(|i| i.path.clone()).collect();
    assert_eq!(columns, sprints(data));
    assert_eq!(with_team(&snap, data), members(data));
    assert_eq!(with_team(&snap, platform), members(platform));
    let e1 = snap.items.iter().find(|i| i.id == ids["E1"]).unwrap();
    assert!(e1.teams.is_empty());
    let dep = |p: &str, q: &str| Dependency {
        predecessor: ids[p],
        successor: ids[q],
    };
    assert!(snap.dependencies.contains(&dep("S42", "F6")));
    let mut outside = snap.outside_dependencies.clone();
    outside.sort_by_key(|d| (d.predecessor, d.successor));
    assert_eq!(outside, vec![dep("S43", "S37"), dep("S44", "S39")]);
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
    assert_eq!(posts("/wiql"), 3);
    assert!(posts("/workitemsbatch") >= 2, "the union, then the parents");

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
    let keys = key_ids(&sc);
    let outside = sc["items"].as_array().unwrap().iter().find(|it| {
        snap.items.iter().any(|w| w.id == keys[s(&it["key"])]) && !in_team_areas(&sc, &team, it)
    });
    assert!(outside.is_some(), "no parent outside the team's areas");
    assert!(snap.iterations.len() < all.iterations.len());
    assert_eq!(snap.calendar, None);
    let encoded = name.replace(' ', "%20");
    let pair = vec![
        format!("{}teamfieldvalues", settings_of(&encoded)),
        format!("{}iterations", settings_of(&encoded)),
    ];
    assert_eq!(
        team_requests(&settings_of(&encoded)),
        [pair.clone(), pair].concat()
    );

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
        .detect(&without_ca, auth.as_ref(), &adomap_core::presets::builtin())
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
        .detect(&settings, auth.as_ref(), &adomap_core::presets::builtin())
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Auth, "{}", err.message);
    assert!(!err.message.contains("not-the-synthetic-pat"));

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

// In-memory store so e2e tests never touch the OS keyring.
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
            team_units: Default::default(),
            previous_profile_id: None,
            ask_profile: false,
            shown_types: vec![],
        },
    );
    settings.active_project = None;
    SettingsForm {
        settings,
        token: String::new(),
    }
}

type DesktopApp = AppService<AzureDevOpsSource, DefaultAuthFactory, MemSecrets, FileStore>;

fn desktop_app(mock: &MockServer, dir: &std::path::Path) -> DesktopApp {
    let app = AppService::new(
        AzureDevOpsSource,
        DefaultAuthFactory,
        MemSecrets::default(),
        FileStore::new(dir.to_path_buf()),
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

    let detected = app.detect_profile().await.unwrap();
    let snap = app
        .save_profile(detected.profile, SaveScope::Process, None, None)
        .unwrap();
    let settings_now = snap.settings.unwrap();
    let atlas = settings_now.active().unwrap().clone();
    assert!(!is_provisional_id(&atlas.id));
    let agile = s(&sc["process"]["id"]).to_lowercase();
    assert_eq!(atlas.process_template_id, agile);
    let shared = snap.profile.unwrap();
    assert_eq!(shared.process_template_id, agile);
    app.refresh().await.unwrap();

    let borealis = s(&sc["otherProjects"][0]["name"]);
    let snap = app
        .save_settings(with_project(settings_now.clone(), borealis))
        .unwrap();
    assert_eq!(snap.profile_source, None);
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

    let cygnus = s(&sc["otherProjects"][1]["name"]);
    app.save_settings(with_project(snap.settings.unwrap(), cygnus))
        .unwrap();
    let _ = app.refresh().await;
    let snap = app.load_state();
    let entry = snap.settings.as_ref().unwrap().active().unwrap();
    assert!(!is_provisional_id(&entry.id));
    assert!(!entry.process_template_id.is_empty());
    assert_ne!(entry.process_template_id, agile);
    assert_eq!(snap.profile_source, None);
    assert!(mock
        .requests()
        .iter()
        .all(|r| r.method != "PATCH" && r.method != "PUT" && r.method != "DELETE"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_refresh_asks_once_for_the_process_of_a_known_project() {
    for process_model in [ProcessModel::Inherited, ProcessModel::Xml] {
        let mock = mock(Options {
            process_model,
            ..Options::default()
        })
        .await;
        let dir = tempfile::tempdir().unwrap();
        let app = desktop_app(&mock, dir.path());
        let detected = app.detect_profile().await.unwrap();
        app.save_profile(detected.profile, SaveScope::Process, None, None)
            .unwrap();
        let before = app.load_state().settings;
        let sent = mock.requests().len();
        let r = app.refresh().await.unwrap();
        assert_eq!((r.moved, r.notice), (None, None));
        assert_eq!(app.load_state().settings, before);
        let requests = mock.requests().split_off(sent);
        let asked = requests
            .iter()
            .filter(|r| r.path_and_query.contains("includeCapabilities"));
        assert_eq!(asked.count(), 1);
        // The id of an XML project takes one more request, and never changes.
        assert!(!requests
            .iter()
            .any(|r| r.path_and_query.contains("/properties")));
    }
}

#[tokio::test]
async fn a_fetch_finds_states_and_links_that_the_profile_does_not_know() {
    let mock = mock(Options::default()).await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let mut profile = detect(&settings, auth.as_ref()).await.profile;
    let start = mock.requests().len();
    let read = async |p: &Profile| {
        let overlay = ProjectOverlay::default();
        let source = AzureDevOpsSource;
        let read = source.fetch_all(&settings, p, &overlay, auth.as_ref());
        read.await.unwrap()
    };
    let all = read(&profile).await;
    let sent = mock.requests().len() - start;
    assert_eq!(all.unknown, Some(Default::default()));

    let story = all.items.iter().find(|i| i.state == "Active").unwrap();
    let name = story.item_type.clone();
    let of_type = profile.types.iter_mut().find(|t| t.name == name).unwrap();
    of_type.states.retain(|s| s.name != "Active");
    let link = profile.links.dependencies.remove(0);
    let some = read(&profile).await;
    // The request for links to hidden items needs a link type.
    assert_eq!(mock.requests().len() - start - sent, sent - 1);
    let unknown = some.unknown.unwrap();
    let count = |ty: &str| {
        let used =
            |i: &&adomap_app::domain::work_item::WorkItem| i.item_type == ty && i.state == "Active";
        all.items.iter().filter(used).count() as u32
    };
    let [state] = &unknown.states[..] else {
        panic!("{:?}", unknown.states)
    };
    assert_eq!((&state.item_type, &*state.state), (&name, "Active"));
    // In the starting point: somebody took them out of the profile.
    assert_eq!((state.items, state.reviewed), (count(&name), true));
    let [found] = &unknown.links[..] else {
        panic!("{:?}", unknown.links)
    };
    assert_eq!((&found.link, found.reviewed), (&link, true));
    assert!(found.items > 1);
}

fn history_item<'a>(
    snap: &'a HistorySnapshot,
    ids: &BTreeMap<String, u32>,
    key: &str,
) -> Option<&'a HistoryItem> {
    snap.items.iter().find(|i| i.id == ids[key])
}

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
    let item = |day: usize, key: &str| history_item(&at[day - 1], &ids, key);
    let points = |day: usize, key: &str| item(day, key).and_then(|i| i.points);
    let state = |day: usize, key: &str| item(day, key).map(|i| i.state.as_str());
    assert_eq!((points(1, "S32"), points(2, "S32")), (Some(3.0), Some(5.0)));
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
    assert!(item(2, "S36").is_none());
    assert_eq!(
        (state(3, "S36"), points(3, "S36")),
        (Some("New"), Some(2.0))
    );
    assert!(item(3, "S37").is_none());
    assert_eq!(item(4, "S37").unwrap().iteration, r"Atlas\Sprint 8");
    assert!(item(1, "S41").is_some());
    assert!(item(2, "S41").is_none());
    assert_eq!(
        (state(2, "S31"), state(3, "S31")),
        (Some("Active"), Some("Completed"))
    );
    assert_eq!(
        (state(7, "S33"), state(8, "S33")),
        (Some("Active"), Some("Completed"))
    );
    let outside_of = |day: usize| -> Vec<u32> {
        let mut v: Vec<u32> = at[day - 1].predecessors.iter().map(|i| i.id).collect();
        v.sort_unstable();
        v
    };
    assert_eq!(outside_of(3), vec![ids["S44"]]);
    assert_eq!(outside_of(4), vec![ids["S43"], ids["S44"]]);
    let parent = s(&sc["items"][ids["S31"] as usize - 1]["parent"]);
    assert_eq!(item(1, "S31").unwrap().parent, Some(ids[parent]));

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
    app.save_profile(detected.profile, SaveScope::Process, None, None)
        .unwrap();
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
    let before = posts();
    assert_eq!(app.history(request.clone()).await.unwrap(), fetched);
    assert_eq!(posts(), before);
    app.refresh().await.unwrap();
    let refreshed = posts();
    assert_eq!(app.history(request.clone()).await.unwrap(), fetched);
    assert_eq!(posts(), refreshed);
    let unix_secs = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs()
    };
    let feed_read_by = unix_secs();
    while unix_secs() == feed_read_by {
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let now = adomap_app::domain::history::instant_from_unix(unix_secs());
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
    assert_eq!(posts(), refreshed + 3);
    let other = HistoryRequest {
        iteration: Some(r"Atlas\Sprint 7".into()),
        ..request.clone()
    };
    assert_ne!(app.history(other).await.unwrap(), fetched);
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
    let overlay = ProjectOverlay {
        wiql_filter: "[System.Title] <> ''".into(),
        ..ProjectOverlay::default()
    };
    let profile = app.load_state().profile.unwrap();
    app.save_profile(profile, SaveScope::Process, Some(overlay), None)
        .unwrap();
    app.refresh().await.unwrap();
    let before = posts();
    app.history(request).await.unwrap();
    assert!(posts() > before);
}

#[derive(Clone, Default)]
struct Keyring(std::sync::Arc<(MemSecrets, std::sync::atomic::AtomicUsize)>);

impl Keyring {
    fn reads(&self) -> usize {
        self.0 .1.swap(0, std::sync::atomic::Ordering::SeqCst)
    }
}

impl SecretStore for Keyring {
    fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
        self.0 .1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.0 .0.get(key)
    }
    fn set(&self, key: &str, token: &str) -> Result<(), AppError> {
        // The macOS library reads the entry before it replaces it.
        self.0 .1.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.0 .0.set(key, token)
    }
    fn delete(&self, key: &str) -> Result<(), AppError> {
        self.0 .0.delete(key)
    }
}

type HeldApp = AppService<AzureDevOpsSource, DefaultAuthFactory, AskOnce<Keyring>, FileStore>;
type OtherProcess = AppService<AzureDevOpsSource, DefaultAuthFactory, Keyring, FileStore>;

async fn held_app(mock: &MockServer, dir: &std::path::Path) -> (HeldApp, OtherProcess, Keyring) {
    let keyring = Keyring::default();
    let files = || FileStore::new(dir.to_path_buf());
    let cli = AppService::new(
        AzureDevOpsSource,
        DefaultAuthFactory,
        keyring.clone(),
        files(),
    );
    let first = Settings {
        connection: settings(mock).connection,
        ..Settings::default()
    };
    let mut form = with_project(first, s(&scenario()["project"]));
    form.token = PAT.into();
    cli.save_settings(form).unwrap();
    let detected = cli.detect_profile().await.unwrap();
    cli.save_profile(detected.profile, SaveScope::Process, None, None)
        .unwrap();
    keyring.reads();
    let secrets = AskOnce::new(keyring.clone());
    let app = AppService::new(AzureDevOpsSource, DefaultAuthFactory, secrets, files())
        .holding_sign_in(true);
    (app, cli, keyring)
}

#[tokio::test(flavor = "multi_thread")]
async fn the_saved_sign_in_is_read_once_until_it_changes() {
    let server = mock(Options::default()).await;
    let dir = tempfile::tempdir().unwrap();
    let (app, cli, keyring) = held_app(&server, dir.path()).await;
    assert!(app.load_state().has_token);
    app.refresh().await.unwrap();
    app.list_projects().await.unwrap();
    app.refresh().await.unwrap();
    assert!(app.load_state().has_token);
    assert_eq!(keyring.reads(), 1);

    let here = app.load_state().settings.unwrap();
    let wrong = Secret::new("synthetic-pat-of-another-account");
    cli.store_token(&here.connection, &wrong).unwrap();
    let err = app.list_projects().await.unwrap_err();
    assert_eq!(err.code, ErrorCode::Auth);
    assert!(!err.message.contains(wrong.expose()) && !format!("{err:?}").contains(wrong.expose()));
    cli.store_token(&here.connection, &Secret::new(PAT))
        .unwrap();
    keyring.reads();
    assert!(app.load_state().has_token);
    app.list_projects().await.unwrap();
    assert_eq!(keyring.reads(), 1, "one read after a sign-in elsewhere");
    cli.forget_token(&here.connection).unwrap();
    assert!(!app.load_state().has_token);
    assert_eq!(
        app.list_projects().await.unwrap_err().code,
        ErrorCode::NoToken
    );

    let save = |settings: &Settings, token: &str| {
        let settings = settings.clone();
        let token = token.into();
        app.save_settings(SettingsForm { settings, token }).unwrap()
    };
    save(&here, wrong.expose());
    assert_eq!(app.list_projects().await.unwrap_err().code, ErrorCode::Auth);
    save(&here, PAT);
    app.list_projects().await.unwrap();
    keyring.reads();
    save(&here, "");
    app.list_projects().await.unwrap();
    assert_eq!(keyring.reads(), 0, "the same connection keeps it");

    let options = Options {
        pat: Some("synthetic-pat-of-the-other-server".into()),
        ..Options::default()
    };
    let elsewhere = MockServer::start(SCENARIO, options).await;
    let mut there = here.clone();
    there.connection.server_url = elsewhere.base_url.clone();
    assert!(!save(&there, "").has_token);
    assert_eq!(
        app.list_projects().await.unwrap_err().code,
        ErrorCode::NoToken
    );
    save(&there, "synthetic-pat-of-the-other-server");
    app.list_projects().await.unwrap();
    keyring.reads();
    assert!(save(&here, "").has_token);
    app.list_projects().await.unwrap();
    assert!(keyring.reads() > 0, "read again for the first server");
    let mut other_collection = here.clone();
    other_collection.connection.collection = "Other".into();
    assert!(!save(&other_collection, "").has_token);
    save(&here, "");
    keyring.reads();
    let mut no_token = here.clone();
    no_token.connection.auth = adomap_app::domain::settings::AuthKind::Windows;
    no_token.connection.server_url = "https://tfs.example.com".into();
    save(&no_token, "");
    save(&here, "");
    assert!(keyring.reads() > 0);
    app.clear_token().unwrap();
    assert_eq!(
        app.list_projects().await.unwrap_err().code,
        ErrorCode::NoToken
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_token_the_server_refuses_is_read_again_only_when_asked() {
    let server = mock(Options::default()).await;
    let dir = tempfile::tempdir().unwrap();
    let (app, cli, keyring) = held_app(&server, dir.path()).await;
    let connection = app.load_state().settings.unwrap().connection;
    let key = connection.token_key();
    cli.store_token(&connection, &Secret::new("synthetic-expired"))
        .unwrap();
    keyring.reads();
    for _ in 0..3 {
        let err = app.refresh().await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);
        assert!(!format!("{err:?}").contains("synthetic-expired"));
    }
    assert!(app.load_state().has_token);
    assert_eq!(keyring.reads(), 1, "no question by itself");
    keyring.set(&key, PAT).unwrap();
    keyring.reads();
    app.refresh().await.unwrap_err();
    assert_eq!(keyring.reads(), 0);
    app.ask_again();
    app.refresh().await.unwrap();
    app.refresh().await.unwrap();
    assert_eq!(keyring.reads(), 1);

    cli.store_token(&connection, &Secret::new("synthetic-expired"))
        .unwrap();
    app.refresh().await.unwrap_err();
    cli.store_token(&connection, &Secret::new(PAT)).unwrap();
    keyring.reads();
    app.refresh().await.unwrap();
    assert_eq!(keyring.reads(), 1, "a new sign-in is read without asking");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_token_without_one_scope_is_not_refused() {
    let options = Options::default();
    *options.refuse_path.lock().unwrap() = Some("/teams".into());
    let server = mock(options).await;
    let dir = tempfile::tempdir().unwrap();
    let (app, _, keyring) = held_app(&server, dir.path()).await;
    for _ in 0..3 {
        app.refresh().await.unwrap();
        let project = app.load_state().settings.unwrap().active_project.unwrap();
        let err = app.list_teams(&project).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);
    }
    assert_eq!(keyring.reads(), 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn one_passing_401_does_not_stop_the_automatic_refreshes() {
    let options = Options::default();
    let refuse = options.refuse_path.clone();
    let server = mock(options).await;
    let dir = tempfile::tempdir().unwrap();
    let (app, _, keyring) = held_app(&server, dir.path()).await;
    app.refresh().await.unwrap();
    *refuse.lock().unwrap() = Some(String::new());
    for _ in 0..3 {
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::Auth);
    }
    *refuse.lock().unwrap() = None;
    app.refresh().await.unwrap();
    app.ask_again();
    app.refresh().await.unwrap();
    assert_eq!(keyring.reads(), 1);
}

fn process_id() -> String {
    s(&scenario()["process"]["id"]).into()
}

/// Without what the two ways may differ in: order inside a level, hidden states, level ids. Fields
/// and links only the project shows.
fn comparable(mut shape: ProcessShape) -> ProcessShape {
    for t in &mut shape.types {
        t.states.retain(|s| s.hidden != Some(true));
    }
    for l in shape.levels.as_mut().unwrap() {
        l.types.sort();
        l.id = None;
    }
    ProcessShape {
        dependencies: None,
        link_types: None,
        fields: None,
        ..shape
    }
}

#[tokio::test]
async fn a_process_is_read_without_a_project_and_again_after_a_change() {
    let changed = std::sync::Arc::default();
    let mock = mock(Options {
        changed_process: std::sync::Arc::clone(&changed),
        ..Options::default()
    })
    .await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let transport = HttpTransport::new(&settings, auth.as_ref()).unwrap();
    let read = async || match read_process(&transport, &process_id()).await.unwrap() {
        ProcessRead::Shape(shape) => shape,
        ProcessRead::NotAvailable(e) => panic!("{e}"),
    };
    let through_project = async || {
        let detection = detect(&settings, auth.as_ref()).await;
        comparable(detection.profile.starting_point.unwrap())
    };
    let before = read().await;
    assert_eq!(mock.requests().len(), 3);
    let hidden = |t: &ProcessType| {
        let states = t.states.iter().filter(|s| s.hidden == Some(true));
        states.map(|s| s.name.clone()).collect::<Vec<_>>()
    };
    for (read, sc) in before
        .types
        .iter()
        .zip(scenario()["process"]["types"].as_array().unwrap())
    {
        let expected = sc["hiddenStates"].as_array().into_iter().flatten();
        let expected: Vec<_> = expected.map(|x| s(&x["name"]).to_string()).collect();
        assert_eq!(hidden(read), expected, "{}", read.name);
    }
    let before = comparable(before);
    assert_eq!(before, through_project().await);

    let mut process = scenario()["process"].clone();
    let removed = process["types"][0]["states"]
        .as_array_mut()
        .unwrap()
        .remove(0);
    process["types"][0]["hiddenStates"] = json!([removed]);
    process["types"][1]["states"][0]["name"] = json!("Just added");
    *changed.lock().unwrap() = Some(process);
    let after = comparable(read().await);
    assert_ne!(after, before);
    assert_eq!(after, through_project().await);
}

#[tokio::test]
async fn a_process_that_cannot_be_read_leaves_the_api_version_alone() {
    for (process_model, code) in [
        (ProcessModel::Xml, ErrorCode::NotFound),
        (ProcessModel::PreviewOnly, ErrorCode::Unexpected),
    ] {
        let mock = mock(Options {
            process_model,
            ..Options::default()
        })
        .await;
        let settings = settings(&mock);
        let auth = pat_auth(&settings, PAT);
        let transport = HttpTransport::new(&settings, auth.as_ref()).unwrap();
        match read_process(&transport, &process_id()).await.unwrap() {
            ProcessRead::NotAvailable(e) => assert_eq!(e.code, code, "{e}"),
            read => panic!("{read:?}"),
        }
        field_names(&transport).await.unwrap();
        // One try each: no request went through the lower versions.
        let sent = mock.requests();
        assert_eq!(sent.len(), 4, "{sent:?}");
        assert!(sent
            .iter()
            .all(|r| r.path_and_query.ends_with("api-version=7.1")));
    }
}

#[tokio::test]
async fn a_check_takes_six_small_requests_and_sees_what_a_new_team_hides() {
    for process_model in [ProcessModel::Inherited, ProcessModel::Xml] {
        for new_team in [false, true] {
            let mock = mock(Options {
                process_model,
                new_team,
                ..Options::default()
            })
            .await;
            let settings = settings(&mock);
            let auth = pat_auth(&settings, PAT);
            let detected = detect(&settings, auth.as_ref()).await;
            let before = mock.requests().len();
            let presets = adomap_core::presets::builtin();
            let checked = AzureDevOpsSource.check(&settings, auth.as_ref(), &presets);
            let checked = checked.await.unwrap();
            let sent = mock.requests().split_off(before);
            assert_eq!(sent.len(), 6, "{sent:?}");
            assert!(sent.iter().all(|r| r.method == "GET"));
            let start = |d: &Detection| d.profile.starting_point.clone().unwrap();
            let mut all = start(&detected);
            all.dependencies = None;
            assert_eq!(start(&checked), all);
            let hidden: &[&str] = if new_team {
                &["Initiative", "Epic"]
            } else {
                &[]
            };
            assert_eq!(checked.team_hidden_types, hidden);
            let is_xml = process_model == ProcessModel::Xml;
            assert_eq!(checked.process_per_project, is_xml);
            assert_eq!(detected.team_hidden_types, hidden);
            assert_eq!(checked.server_fields, detected.server_fields);
            for l in scenario()["process"]["linkTypes"].as_array().unwrap() {
                let name = checked.link_names.get(s(&l["referenceName"]));
                assert_eq!(name.map(String::as_str), l["name"].as_str());
            }
        }
    }
}

#[tokio::test]
async fn detection_asks_for_the_default_team_only_when_another_one_is_chosen() {
    let mock = mock(Options::default()).await;
    let auth = pat_auth(&settings(&mock), PAT);
    for (team, requests) in [("", 2), ("Atlas Team", 2), ("Atlas Data", 3)] {
        let mut settings = settings(&mock);
        settings.team = team.into();
        let before = mock.requests().len();
        detect(&settings, auth.as_ref()).await;
        let sent = mock.requests().split_off(before);
        let sent = sent
            .iter()
            .filter(|r| r.path_and_query.contains("backlogconfiguration"));
        assert_eq!(sent.count(), requests, "{team}");
    }
}

#[tokio::test]
async fn a_project_with_the_xml_model_gives_the_same_process_as_an_inherited_one() {
    // A state whose own category is wrong in the XML model.
    let mut process = scenario()["process"].clone();
    let states = process["types"][1]["states"].as_array_mut().unwrap();
    let resolved = states.iter_mut().find(|x| x["name"] == "Resolved").unwrap();
    resolved["category"] = json!("InProgress");
    let mut seen = Vec::new();
    for process_model in [ProcessModel::Inherited, ProcessModel::Xml] {
        let mock = mock(Options {
            process_model,
            changed_process: std::sync::Arc::new(std::sync::Mutex::new(Some(process.clone()))),
            ..Options::default()
        })
        .await;
        let settings = settings(&mock);
        let auth = pat_auth(&settings, PAT);
        let found = detect(&settings, auth.as_ref()).await.profile;
        let mut shape = comparable(found.starting_point.unwrap());
        if process_model == ProcessModel::Inherited {
            // The XML model gives no reliable category for these.
            for t in &mut shape.types {
                t.states.retain(|s| s.category != StateCategory::Removed);
            }
        }
        let transport = HttpTransport::new(&settings, auth.as_ref()).unwrap();
        let info = project_info(&transport, "Atlas").await.unwrap();
        // The list does not ask for the id of an XML project.
        let before = mock.requests().len();
        let projects = AzureDevOpsSource
            .list_projects(&settings.connection, auth.as_ref())
            .await
            .unwrap();
        assert_eq!(mock.requests().len(), before + 1 + projects.len());
        seen.push((shape, found.types, info));
    }
    assert_eq!(seen[0], seen[1]);
}

#[tokio::test]
async fn the_process_id_of_an_xml_project_takes_one_preview_request() {
    let refuse = std::sync::Arc::default();
    let mock = mock(Options {
        process_model: ProcessModel::Xml,
        refuse_path: std::sync::Arc::clone(&refuse),
        ..Options::default()
    })
    .await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let transport = HttpTransport::new(&settings, auth.as_ref()).unwrap();
    let info = project_info(&transport, "Atlas").await.unwrap();
    assert_eq!(info.process_template_id, process_id());
    field_names(&transport).await.unwrap();
    let sent = mock.requests();
    let versions: Vec<_> = sent
        .iter()
        .map(|r| r.path_and_query.rsplit("api-version=").next().unwrap())
        .collect();
    assert_eq!(versions, ["7.1", "7.1-preview.1", "7.1"]);

    *refuse.lock().unwrap() = Some("/properties".into());
    let refused = project_info(&transport, "Atlas").await.unwrap_err();
    assert_eq!(refused.code, ErrorCode::Auth);
}

#[tokio::test]
async fn a_process_id_cannot_lead_to_another_address() {
    let mock = mock(Options::default()).await;
    let settings = settings(&mock);
    let auth = pat_auth(&settings, PAT);
    let transport = HttpTransport::new(&settings, auth.as_ref()).unwrap();
    for id in ["..", ".", "../projects", "%2e%2e", "a\\b", "word"] {
        let read = read_process(&transport, id).await.unwrap();
        assert!(matches!(read, ProcessRead::NotAvailable(_)), "{id}");
    }
    assert!(mock.requests().is_empty());
}
