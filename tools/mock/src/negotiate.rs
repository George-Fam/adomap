//! Fake Negotiate stub for handshake plumbing only: tokens are fixed ASCII, nothing is verified
//! cryptographically. Mimics IIS quirks: NTLM listed before Negotiate, two challenges in one
//! `WWW-Authenticate` value with a tab separator, and connection-bound stages keyed by peer
//! address so a leg on a new TCP connection is refused.
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::extract::ConnectInfo;
use axum::http::{header, Request, Response, StatusCode};
use axum::Router;

use crate::util::base64_encode;

pub const CLIENT_1: &str = "fake-client-token-1";
pub const SERVER_1: &str = "fake-server-challenge-1";
pub const CLIENT_2: &str = "fake-client-token-2";
pub const SERVER_FINAL: &str = "fake-server-mutual-token";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Final {
    Token(String),
    NoToken,
    EchoError,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Leg {
    pub peer: SocketAddr,
    pub version: String,
    pub method: String,
    pub path_and_query: String,
    pub authorization: Option<String>,
    pub body: Vec<u8>,
}

pub struct NegotiateStub {
    pub base_url: String,
    pub ca_pem: Option<String>,
    legs: Arc<Mutex<Vec<Leg>>>,
    task: tokio::task::JoinHandle<()>,
}

struct State {
    last: Final,
    legs: Arc<Mutex<Vec<Leg>>>,
    stages: Mutex<HashMap<SocketAddr, u8>>,
}

fn response(status: StatusCode, challenges: &[String], body: String) -> Response<Body> {
    let mut builder = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json");
    for challenge in challenges {
        builder = builder.header(header::WWW_AUTHENTICATE, challenge.as_str());
    }
    builder.body(Body::from(body)).expect("response")
}

async fn handle(state: &State, peer: SocketAddr, req: Request<Body>) -> Response<Body> {
    let (parts, body) = req.into_parts();
    let body = to_bytes(body, 1024 * 1024)
        .await
        .unwrap_or_default()
        .to_vec();
    let authorization = parts
        .headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .map(str::to_string);
    state.legs.lock().unwrap().push(Leg {
        peer,
        version: format!("{:?}", parts.version),
        method: parts.method.to_string(),
        path_and_query: parts
            .uri
            .path_and_query()
            .map(|p| p.as_str().to_string())
            .unwrap_or_default(),
        authorization: authorization.clone(),
        body,
    });
    let refused = || {
        response(
            StatusCode::UNAUTHORIZED,
            &["Negotiate".to_string()],
            r#"{"message":"refused"}"#.into(),
        )
    };
    let mut stages = state.stages.lock().unwrap();
    let stage = stages.get(&peer).copied().unwrap_or(0);
    match authorization.as_deref() {
        None => {
            stages.insert(peer, 1);
            response(
                StatusCode::UNAUTHORIZED,
                &[
                    "NTLM".to_string(),
                    "Basic realm=\"adomap\"".to_string(),
                    "Negotiate".to_string(),
                ],
                r#"{"message":"sign in"}"#.into(),
            )
        }
        Some(v) if v == format!("Negotiate {}", base64_encode(CLIENT_1)) && stage == 1 => {
            stages.insert(peer, 2);
            response(
                StatusCode::UNAUTHORIZED,
                &[format!("Negotiate\t{}, NTLM", base64_encode(SERVER_1))],
                r#"{"message":"continue"}"#.into(),
            )
        }
        Some(v) if v == format!("Negotiate {}", base64_encode(CLIENT_2)) && stage == 2 => {
            stages.remove(&peer);
            match &state.last {
                Final::Token(token) => response(
                    StatusCode::OK,
                    &[format!("Negotiate {}", base64_encode(token))],
                    r#"{"count":0,"value":[]}"#.into(),
                ),
                Final::NoToken => response(StatusCode::OK, &[], r#"{"count":0,"value":[]}"#.into()),
                Final::EchoError => {
                    let message = format!(
                        "Rejected {v}; token {}; challenge {}; raw Negotiate {}",
                        base64_encode(CLIENT_2),
                        base64_encode(SERVER_1),
                        base64_encode(SERVER_1)
                    );
                    response(
                        StatusCode::BAD_REQUEST,
                        &[],
                        serde_json::json!({ "message": message }).to_string(),
                    )
                }
            }
        }
        Some(_) => refused(),
    }
}

impl NegotiateStub {
    pub async fn start(use_tls: bool, last: Final) -> NegotiateStub {
        let legs = Arc::new(Mutex::new(Vec::new()));
        let state = Arc::new(State {
            last,
            legs: legs.clone(),
            stages: Mutex::new(HashMap::new()),
        });
        let app = Router::new().fallback(
            move |ConnectInfo(peer): ConnectInfo<SocketAddr>, req: Request<Body>| {
                let state = state.clone();
                async move { handle(&state, peer, req).await }
            },
        );
        let (task, base_url, ca_pem) = crate::util::serve(app, use_tls, 0).await;
        NegotiateStub {
            base_url,
            ca_pem,
            legs,
            task,
        }
    }

    pub fn legs(&self) -> Vec<Leg> {
        self.legs.lock().unwrap().clone()
    }

    pub fn encode(text: &str) -> String {
        base64_encode(text)
    }
}

impl Drop for NegotiateStub {
    fn drop(&mut self) {
        self.task.abort();
    }
}
