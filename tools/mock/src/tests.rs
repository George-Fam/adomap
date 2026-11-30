//! Smoke tests. A raw HTTP/1.1 client keeps the crate free of extra dependencies.
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use crate::{MockServer, Options, SCENARIO};

/// Returns (status, headers text, body).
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
    assert_eq!(
        v["value"][0]["fields"]["System.AssignedTo"]["displayName"],
        "Morgan Example"
    );
    let too_many: Vec<u32> = (1..=201).collect();
    let (st, _, _) = http(
        &m.base_url,
        "POST",
        &format!("{base}/workitemsbatch?api-version=7.1"),
        &[],
        Some(&json!({ "ids": too_many })),
    )
    .await;
    assert_eq!(st, 400);
}

#[tokio::test]
async fn auth_and_version_errors() {
    let opts = Options {
        pat: Some("secret".into()),
        ..Options::default()
    };
    let m = MockServer::start(SCENARIO, opts).await;
    let path = "/DefaultCollection/_apis/projects/Atlas?api-version=7.1";
    let (st, head, _) = http(&m.base_url, "GET", path, &[], None).await;
    assert_eq!(st, 401);
    assert!(head.to_ascii_lowercase().contains("www-authenticate"));
    // base64("user:secret")
    let auth = "Authorization: Basic dXNlcjpzZWNyZXQ=";
    let (st, _, body) = http(&m.base_url, "GET", path, &[auth], None).await;
    assert_eq!(st, 200, "{body}");
    let newer = "/DefaultCollection/_apis/projects/Atlas?api-version=9.0";
    let (st, _, body) = http(&m.base_url, "GET", newer, &[auth], None).await;
    assert_eq!(st, 400);
    assert!(body.contains("VssInvalidApiResourceVersionException"));
}

#[tokio::test]
async fn tls_returns_ca_and_listens() {
    let opts = Options {
        tls: true,
        ..Options::default()
    };
    let m = MockServer::start(SCENARIO, opts).await;
    assert!(m.base_url.starts_with("https://127.0.0.1:"));
    assert!(m.ca_pem.as_deref().unwrap().contains("BEGIN CERTIFICATE"));
    // A TLS handshake needs a client library; here only check the port accepts connections.
    TcpStream::connect(m.base_url.trim_start_matches("https://"))
        .await
        .unwrap();
}
