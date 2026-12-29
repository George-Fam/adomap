use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::{link_loop, MockServer, Options, ProcessModel, SCENARIO};

async fn http(
    base: &str,
    method: &str,
    path: &str,
    headers: &[&str],
    body: Option<&Value>,
) -> (u16, String, String) {
    let addr = base.trim_start_matches("http://");
    let mut s = TcpStream::connect(addr).await.unwrap();
    let payload = body.map(|b| b.to_string()).unwrap_or_default();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: {addr}\r\nConnection: close\r\n");
    for h in headers {
        req += &format!("{h}\r\n");
    }
    if body.is_some() {
        req += &format!(
            "Content-Type: application/json\r\nContent-Length: {}\r\n",
            payload.len()
        );
    }
    req += "\r\n";
    req += &payload;
    s.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    s.read_to_end(&mut buf).await.unwrap();
    let text = String::from_utf8_lossy(&buf).into_owned();
    let (head, body) = text.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, head.to_string(), body.to_string())
}

async fn get_json(base: &str, path: &str) -> Value {
    let (status, _, body) = http(base, "GET", path, &[], None).await;
    assert_eq!(status, 200, "{path}: {body}");
    serde_json::from_str(&body).unwrap()
}

#[tokio::test]
async fn serves_types_and_records_requests() {
    let m = MockServer::start(SCENARIO, Options::default()).await;
    assert!(m.ca_pem.is_none());
    let v = get_json(
        &m.base_url,
        "/DefaultCollection/Atlas/_apis/wit/workitemtypes?api-version=7.1",
    )
    .await;
    let names: Vec<&str> = v["value"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert!(names.contains(&"Initiative") && names.contains(&"Task"));
    let cfg = get_json(
        &m.base_url,
        "/DefaultCollection/Atlas/Atlas%20Team/_apis/work/backlogconfiguration?api-version=7.1",
    )
    .await;
    assert_eq!(
        cfg["backlogFields"]["typeFields"]["Effort"],
        "Microsoft.VSTS.Scheduling.StoryPoints"
    );
    let tree = get_json(
        &m.base_url,
        "/DefaultCollection/Atlas/_apis/wit/classificationnodes/Iterations?$depth=4&api-version=7.1",
    )
    .await;
    assert_eq!(tree["children"][0]["path"], "\\Atlas\\Iteration\\Sprint 1");
    assert_eq!(m.requests().len(), 3);
    assert_eq!(m.requests()[0].method, "GET");
    let (status, _, _) = http(
        &m.base_url,
        "DELETE",
        "/DefaultCollection/_apis/projects/Atlas?api-version=7.1",
        &[],
        None,
    )
    .await;
    assert_eq!(status, 405);
}

#[tokio::test]
async fn wiql_then_batch() {
    let m = MockServer::start(SCENARIO, Options::default()).await;
    let base = "/DefaultCollection/Atlas/_apis/wit";
    let (st, _, body) = http(
        &m.base_url,
        "POST",
        &format!("{base}/wiql?api-version=7.1"),
        &[],
        Some(&json!({ "query": "SELECT [System.Id] FROM WorkItems WHERE [System.WorkItemType] IN ('Initiative', 'Epic')" })),
    )
    .await;
    assert_eq!(st, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    let ids: Vec<u64> = v["workItems"]
        .as_array()
        .unwrap()
        .iter()
        .map(|w| w["id"].as_u64().unwrap())
        .collect();
    assert!(!ids.is_empty() && ids[0] == 1);
    let (st, _, body) = http(
        &m.base_url,
        "POST",
        &format!("{base}/workitemsbatch?api-version=7.1"),
        &[],
        Some(&json!({ "ids": ids, "$expand": "Relations", "errorPolicy": "Omit" })),
    )
    .await;
    assert_eq!(st, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["count"], ids.len());
    let who = &v["value"][0]["fields"]["System.AssignedTo"];
    assert_eq!(who["displayName"], "Morgan Example");
    assert!(who["id"].is_null() && who.get("uniqueName").is_none());
    let too_many: Vec<u32> = (1..=201).collect();
    let (st, _, body) = http(
        &m.base_url,
        "POST",
        &format!("{base}/workitemsbatch?api-version=7.1"),
        &[],
        Some(&json!({ "ids": too_many })),
    )
    .await;
    assert_eq!(st, 500);
    assert!(body.contains("VS403474"), "{body}");
}

#[tokio::test]
async fn auth_and_version_errors() {
    let opts = Options {
        pat: Some("secret".into()),
        ..Options::default()
    };
    let m = MockServer::start(SCENARIO, opts).await;
    let path = "/DefaultCollection/_apis/projects/Atlas?api-version=7.1";
    let (st, head, body) = http(&m.base_url, "GET", path, &[], None).await;
    assert_eq!(st, 401);
    let head = head.to_ascii_lowercase();
    for challenge in [
        "www-authenticate: bearer",
        "www-authenticate: basic realm=",
        "www-authenticate: ntlm",
    ] {
        assert!(head.contains(challenge), "{head}");
    }
    assert!(body.starts_with("\u{feff}<!DOCTYPE html"), "{body}");
    let accept = "Accept: application/json";
    let (st, _, body) = http(&m.base_url, "GET", path, &[accept], None).await;
    assert_eq!(st, 401);
    let json = body.strip_prefix('\u{feff}').expect("BOM");
    let v: Value = serde_json::from_str(json).unwrap();
    assert_eq!(v["typeKey"], "UnauthorizedRequestException");
    assert!(v["message"].as_str().unwrap().starts_with("TF400813:"));
    // base64("user:secret")
    let auth = "Authorization: Basic dXNlcjpzZWNyZXQ=";
    let (st, _, body) = http(&m.base_url, "GET", path, &[auth], None).await;
    assert_eq!(st, 200, "{body}");
    let at = |v: &str| format!("/DefaultCollection/_apis/projects/Atlas{v}");
    for ok in ["", "?api-version=7.2-preview", "?api-version=7.2-preview.1"] {
        let (st, _, body) = http(&m.base_url, "GET", &at(ok), &[auth], None).await;
        assert_eq!(st, 200, "{ok}: {body}");
    }
    let (st, _, body) = http(&m.base_url, "GET", &at("?api-version=7.2"), &[auth], None).await;
    assert_eq!(st, 400);
    assert!(body.contains("VssInvalidPreviewVersionException"), "{body}");
    let (st, _, body) = http(&m.base_url, "GET", &at("?api-version=9.0"), &[auth], None).await;
    assert_eq!(st, 400);
    assert!(body.contains("VssVersionOutOfRangeException"));
    assert!(body.contains("The latest REST API version this server supports is 7.2."));
}

#[tokio::test]
async fn bearer_and_cors_are_opt_in() {
    let path = "/DefaultCollection/_apis/projects/Atlas?api-version=7.1";
    let listed = "Origin: http://localhost:5173";
    let bearer = "Authorization: Bearer synthetic-bearer";
    let basic = "Authorization: Basic dXNlcjpzZWNyZXQ="; // base64("user:secret")

    let m = MockServer::start(SCENARIO, Options::default()).await;
    let (_, head, _) = http(&m.base_url, "GET", path, &[listed], None).await;
    assert!(
        !head.to_ascii_lowercase().contains("access-control-"),
        "{head}"
    );
    let (st, _, _) = http(&m.base_url, "OPTIONS", path, &[listed], None).await;
    assert_eq!(st, 405);

    let opts = Options {
        pat: Some("secret".into()),
        bearer: Some("synthetic-bearer".into()),
        cors_origin: Some("http://localhost:5173".into()),
        ..Options::default()
    };
    let m = MockServer::start(SCENARIO, opts).await;
    for auth in [bearer, basic] {
        let (st, _, body) = http(&m.base_url, "GET", path, &[auth], None).await;
        assert_eq!(st, 200, "{body}");
    }
    let wrong = "Authorization: Bearer other";
    assert_eq!(http(&m.base_url, "GET", path, &[wrong], None).await.0, 401);
    let (st, head, _) = http(&m.base_url, "GET", path, &[listed, bearer], None).await;
    assert_eq!(st, 200);
    let head = head.to_ascii_lowercase();
    assert!(
        head.contains("access-control-allow-origin: http://localhost:5173"),
        "{head}"
    );
    let (st, head, _) = http(&m.base_url, "OPTIONS", path, &[listed], None).await;
    assert_eq!(st, 204);
    assert!(head
        .to_ascii_lowercase()
        .contains("access-control-allow-methods: get, post"));
    let other = "Origin: http://evil.example.net";
    let (_, head, _) = http(&m.base_url, "GET", path, &[other, bearer], None).await;
    let head = head.to_ascii_lowercase();
    assert!(!head.contains("access-control-"), "{head}");
    assert!(head.contains("vary: origin"), "{head}");
    assert_eq!(
        http(&m.base_url, "OPTIONS", path, &[other], None).await.0,
        401
    );
    assert!(m.requests().iter().any(|r| r.method == "OPTIONS"));
}

#[tokio::test]
async fn tls_handshake_with_and_without_the_ca() {
    let opts = Options {
        tls: true,
        ..Options::default()
    };
    let m = MockServer::start(SCENARIO, opts).await;
    assert!(m.base_url.starts_with("https://127.0.0.1:"));
    let pem = m.ca_pem.clone().unwrap();
    assert!(pem.contains("BEGIN CERTIFICATE"));
    let url = format!(
        "{}/DefaultCollection/_apis/projects/Atlas?api-version=7.1",
        m.base_url
    );
    let ca = reqwest::Certificate::from_pem(pem.as_bytes()).unwrap();
    let trusting = reqwest::Client::builder()
        .tls_certs_only([ca])
        .build()
        .unwrap();
    let resp = trusting.get(&url).send().await.unwrap();
    assert_eq!(resp.status(), 200);
    let v: Value = serde_json::from_slice(&resp.bytes().await.unwrap()).unwrap();
    assert_eq!(v["name"], "Atlas");

    let err = reqwest::Client::new().get(&url).send().await.unwrap_err();
    assert!(err.is_connect(), "{err:?}");
}

#[tokio::test]
async fn hierarchy_wiql_field_limited_batch_and_link_pairs() {
    let m = MockServer::start(SCENARIO, Options::default()).await;
    let base = "/DefaultCollection/Atlas/_apis/wit";
    let q = "SELECT [System.Id] FROM WorkItemLinks WHERE [Source].[System.TeamProject] = @project AND [System.Links.LinkType] = 'System.LinkTypes.Hierarchy-Reverse' MODE (MustContain)";
    let (st, _, body) = http(
        &m.base_url,
        "POST",
        &format!("{base}/wiql?api-version=7.1"),
        &[],
        Some(&json!({ "query": q })),
    )
    .await;
    assert_eq!(st, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    let rels = v["workItemRelations"].as_array().unwrap();
    assert!(rels[0]["source"].is_null() && rels[0]["rel"].is_null());
    let linked = rels.iter().find(|r| !r["rel"].is_null()).unwrap();
    assert_eq!(linked["rel"], "System.LinkTypes.Hierarchy-Reverse");
    let (st, _, body) = http(
        &m.base_url,
        "POST",
        &format!("{base}/workitemsbatch?api-version=7.1"),
        &[],
        Some(&json!({ "ids": [1, 2], "fields": ["System.WorkItemType"], "errorPolicy": "Omit" })),
    )
    .await;
    assert_eq!(st, 200, "{body}");
    let v: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(v["value"][0]["fields"].as_object().unwrap().len(), 1);
    assert!(v["value"][0].get("relations").is_none());
    let v = get_json(
        &m.base_url,
        &format!("{base}/workitemrelationtypes?api-version=7.1"),
    )
    .await;
    let rev = v["value"]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["referenceName"] == "System.LinkTypes.Hierarchy-Reverse")
        .unwrap();
    assert_eq!(rev["attributes"]["isForward"], false);
    assert_eq!(
        rev["attributes"]["oppositeEndReferenceName"],
        "System.LinkTypes.Hierarchy-Forward"
    );
    let all = v["value"].as_array().unwrap();
    let topology = |t: &str| {
        all.iter()
            .filter(|r| r["attributes"]["topology"] == t)
            .count()
    };
    assert_eq!(topology("dependency"), 12);
    let remote: Vec<&Value> = all
        .iter()
        .filter(|r| r["attributes"]["remote"] == true)
        .collect();
    assert_eq!(remote.len(), 2);
    let far = remote[0]["referenceName"].as_str().unwrap();
    let q = format!("SELECT [System.Id] FROM WorkItemLinks WHERE [Source].[System.TeamProject] = @project AND [System.Links.LinkType] = '{far}' MODE (MustContain)");
    let (st, _, body) = http(
        &m.base_url,
        "POST",
        &format!("{base}/wiql?api-version=7.1"),
        &[],
        Some(&json!({ "query": q })),
    )
    .await;
    assert_eq!(st, 400, "{body}");
    assert!(body.contains(&format!("'{far}'")), "{body}");
    let related = all
        .iter()
        .find(|r| r["attributes"]["topology"] == "network")
        .unwrap();
    assert!(related["attributes"].get("isForward").is_none());
    assert!(all
        .iter()
        .any(|r| r["attributes"]["usage"] == "resourceLink"));
}

#[tokio::test]
async fn link_query_refuses_or_between_source_and_target() {
    let m = MockServer::start(SCENARIO, Options::default()).await;
    let ask = async |filters: &str| {
        let q = format!("SELECT [System.Id] FROM WorkItemLinks WHERE ([Source].[System.TeamProject] = @project) AND {filters} MODE (MustContain)");
        let path = "/DefaultCollection/Atlas/_apis/wit/wiql?api-version=7.1";
        let body = json!({ "query": q });
        http(&m.base_url, "POST", path, &[], Some(&body)).await.0
    };
    let types = |end: &str| format!("[{end}].[System.WorkItemType] IN ('Task')");
    let (source, target) = (types("Source"), types("Target"));
    assert_eq!(ask(&format!("({source} OR {target})")).await, 400);
    assert_eq!(ask(&format!("({source}) AND ({target})")).await, 200);
}

fn linked(links: &[(&str, &str)]) -> String {
    let mut sc: Value = serde_json::from_str(SCENARIO).unwrap();
    sc["dependencies"] = links
        .iter()
        .map(|(p, s)| json!({ "predecessor": p, "successor": s }))
        .collect();
    sc.to_string()
}

#[test]
fn a_link_that_closes_a_loop_is_named_with_its_chain() {
    assert_eq!(link_loop(SCENARIO), None);
    assert_eq!(
        link_loop(&linked(&[("S1", "S2"), ("S1", "S3"), ("S2", "S3")])),
        None
    );
    for (links, chain) in [
        (vec![("S1", "S2"), ("S2", "S1")], "(S2 -> S1 -> S2)"),
        (
            vec![("S1", "S2"), ("S2", "S3"), ("S1", "S4"), ("S3", "S1")],
            "(S3 -> S1 -> S2 -> S3)",
        ),
        (vec![("S1", "S1")], "(S1 -> S1)"),
    ] {
        let refused = link_loop(&linked(&links)).unwrap();
        assert!(
            refused.contains(chain) && refused.contains("TF201035"),
            "{refused}"
        );
    }
}

#[tokio::test]
#[should_panic(expected = "TF201035")]
async fn a_scenario_with_a_loop_does_not_start() {
    MockServer::start(&linked(&[("S1", "S2"), ("S2", "S1")]), Options::default()).await;
}

#[tokio::test]
async fn loops_are_served_when_allowed() {
    let options = Options {
        allow_link_loops: true,
        ..Options::default()
    };
    MockServer::start(&linked(&[("S1", "S2"), ("S2", "S1")]), options).await;
}

#[tokio::test]
async fn serves_the_process_as_the_server_does() {
    let id = "5a1c0000-0000-4000-8000-0000000000a1";
    let route = format!("/DefaultCollection/_apis/work/processes/{id}");
    let project = "/DefaultCollection/_apis/projects/Atlas?includeCapabilities=true";
    let m = MockServer::start(SCENARIO, Options::default()).await;
    let list = get_json(&m.base_url, "/DefaultCollection/_apis/work/processes").await;
    assert_eq!(list["value"][0]["typeId"], id);
    let types = format!("{route}/workitemtypes?$expand=states,behaviors");
    let types = get_json(&m.base_url, &types).await;
    let of = |name: &str| {
        let mut all = types["value"].as_array().unwrap().iter();
        all.find(|t| t["name"] == name).unwrap()
    };
    let states = of("User Story")["states"].as_array().unwrap();
    let closed: Vec<&Value> = states.iter().filter(|s| s["name"] == "Closed").collect();
    assert_eq!(closed.len(), 2);
    assert!(closed[0].get("hidden").is_none() && closed[1]["hidden"] == true);
    assert_eq!(of("Bug")["behaviors"], json!([]));
    let bare = get_json(&m.base_url, &format!("{route}/workitemtypes")).await;
    assert!(bare["value"][0].get("states").is_none());
    let fields = format!("{route}/behaviors?$expand=combinedFields");
    let fields = get_json(&m.base_url, &fields).await.to_string();
    assert!(fields.contains("StoryPoints") && fields.contains("StackRank"));

    let xml = Options {
        process_model: ProcessModel::Xml,
        ..Options::default()
    };
    let m = MockServer::start(SCENARIO, xml).await;
    let list = get_json(&m.base_url, "/DefaultCollection/_apis/work/processes").await;
    assert_eq!(list["value"][0]["customizationType"], "custom");
    let refused = http(&m.base_url, "GET", &format!("{route}/behaviors"), &[], None).await;
    assert_eq!(refused.0, 404);
    let template = &get_json(&m.base_url, project).await["capabilities"]["processTemplate"];
    assert!(template["templateTypeId"].is_null() && template["templateName"].is_string());

    let properties = "/DefaultCollection/_apis/projects/Atlas/properties?keys=System.ProcessTemplateTypeAtCreation&api-version=7.1";
    let refused = http(&m.base_url, "GET", properties, &[], None).await;
    assert_eq!(refused.0, 400);
    let found = get_json(&m.base_url, &format!("{properties}-preview.1")).await;
    let id = found["value"][0]["value"].as_str().unwrap();
    assert!(id.len() == 32 && !id.contains('-'));
}
