//! A fake Negotiate server for the client's handshake plumbing (not the server's real
//! protocol: the tokens are fixed ASCII strings, base64-encoded, and nothing is verified
//! cryptographically). Dev and test only.
//!
//! Exchange, per TCP connection, as IIS runs a two-leg Negotiate/NTLM handshake:
//! 1. no `Authorization`: `401` with three `WWW-Authenticate` values, NTLM first: `NTLM`,
//!    `Basic realm="adomap"`, `Negotiate` (the client must still choose Negotiate);
//! 2. `Negotiate base64(CLIENT_1)`: `401`, `WWW-Authenticate: Negotiate<TAB>base64(SERVER_1), NTLM`
//!    (two challenges in one value, a tab after the scheme);
//! 3. `Negotiate base64(CLIENT_2)`: `200` with `WWW-Authenticate: Negotiate base64(final)`
//!    (the mutual-auth token, `Final::Token`), or a `400` that echoes the client's header and
//!    the server's challenge (`Final::EchoError`).
//!
//! A token that comes on another connection than the previous leg is refused with a bare
//! `401 Negotiate`, as a connection-bound scheme would be. Every leg is recorded with its
//! peer address (one per TCP connection) and HTTP version.
use std::collections::HashMap;
use std::net::{SocketAddr, TcpListener};
use std::sync::{Arc, Mutex};

use axum::body::{to_bytes, Body};
use axum::extract::ConnectInfo;
use axum::http::{header, Request, Response, StatusCode};
use axum::Router;

use crate::tls;

pub const CLIENT_1: &str = "fake-client-token-1";
pub const SERVER_1: &str = "fake-server-challenge-1";
pub const CLIENT_2: &str = "fake-client-token-2";
pub const SERVER_FINAL: &str = "fake-server-mutual-token";

/// What the last leg answers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Final {
    /// `200` with `WWW-Authenticate: Negotiate base64(token)`.
    Token(String),
    /// `200` without `WWW-Authenticate`.
    NoToken,
    /// `400` whose message echoes the client's `Authorization` value, its token and the
    /// server's last challenge.
    EchoError,
}

/// One request the stub received.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Leg {
    /// Client address: the same for every request on one TCP connection.
    pub peer: SocketAddr,
    /// `HTTP/1.1` or `HTTP/2.0`.
    pub version: String,
    pub method: String,
    pub path_and_query: String,
    pub authorization: Option<String>,
    pub body: Vec<u8>,
}

/// A running stub. Stops when dropped.
pub struct NegotiateStub {
    /// e.g. `https://127.0.0.1:41234`.
    pub base_url: String,
    /// PEM of the generated CA when started with TLS.
    pub ca_pem: Option<String>,
    legs: Arc<Mutex<Vec<Leg>>>,
    task: tokio::task::JoinHandle<()>,
}

struct State {
    last: Final,
    legs: Arc<Mutex<Vec<Leg>>>,
    /// Handshake stage per connection: 1 after the bare 401, 2 after the challenge.
    stages: Mutex<HashMap<SocketAddr, u8>>,
}

fn b64(text: &str) -> String {
    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in text.as_bytes().chunks(3) {
        let b = [
            chunk[0],
            *chunk.get(1).unwrap_or(&0),
            *chunk.get(2).unwrap_or(&0),
        ];
        let n = (u32::from(b[0]) << 16) | (u32::from(b[1]) << 8) | u32::from(b[2]);
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ALPHABET[(n >> (18 - 6 * i)) as usize & 63] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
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
        Some(v) if v == format!("Negotiate {}", b64(CLIENT_1)) && stage == 1 => {
            stages.insert(peer, 2);
            response(
                StatusCode::UNAUTHORIZED,
                &[format!("Negotiate\t{}, NTLM", b64(SERVER_1))],
                r#"{"message":"continue"}"#.into(),
            )
        }
        Some(v) if v == format!("Negotiate {}", b64(CLIENT_2)) && stage == 2 => {
            stages.remove(&peer);
            match &state.last {
                Final::Token(token) => response(
                    StatusCode::OK,
                    &[format!("Negotiate {}", b64(token))],
                    r#"{"count":0,"value":[]}"#.into(),
                ),
                Final::NoToken => response(StatusCode::OK, &[], r#"{"count":0,"value":[]}"#.into()),
                Final::EchoError => {
                    let message = format!(
                        "Rejected {v}; token {}; challenge {}; raw Negotiate {}",
                        b64(CLIENT_2),
                        b64(SERVER_1),
                        b64(SERVER_1)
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
    /// Starts on `127.0.0.1` with a free port; HTTPS (certificate from a CA generated here,
    /// HTTP/2 offered by ALPN) when `tls` is set.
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
        let service = app.into_make_service_with_connect_info::<SocketAddr>();
        let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], 0))).expect("bind");
        listener.set_nonblocking(true).expect("nonblocking");
        let port = listener.local_addr().expect("local addr").port();
        if use_tls {
            let m = tls::generate();
            let config = axum_server::tls_rustls::RustlsConfig::from_pem(
                m.cert_pem.into(),
                m.key_pem.into(),
            )
            .await
            .expect("tls config");
            let server = axum_server::from_tcp_rustls(listener, config).expect("tls server");
            let task = tokio::spawn(async move {
                let _ = server.serve(service).await;
            });
            NegotiateStub {
                base_url: format!("https://127.0.0.1:{port}"),
                ca_pem: Some(m.ca_pem),
                legs,
                task,
            }
        } else {
            let server = axum_server::from_tcp(listener).expect("server");
            let task = tokio::spawn(async move {
                let _ = server.serve(service).await;
            });
            NegotiateStub {
                base_url: format!("http://127.0.0.1:{port}"),
                ca_pem: None,
                legs,
                task,
            }
        }
    }

    /// Every request received so far, in order.
    pub fn legs(&self) -> Vec<Leg> {
        self.legs.lock().unwrap().clone()
    }

    /// `base64(text)`, as the stub encodes tokens.
    pub fn encode(text: &str) -> String {
        b64(text)
    }
}

impl Drop for NegotiateStub {
    fn drop(&mut self) {
        self.task.abort();
    }
}
