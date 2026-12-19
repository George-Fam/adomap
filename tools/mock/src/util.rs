//! Helpers shared by the mock and the Negotiate stub: server startup and base64.
use std::net::{SocketAddr, TcpListener};

use axum::Router;

use crate::tls;

/// Binds `127.0.0.1:port` (`0`: any free port) and serves `app` in a task, over HTTPS with a
/// certificate from a CA generated here (HTTP/2 offered by ALPN) when `use_tls` is set.
/// Returns the task, the base URL and the CA PEM (TLS only). Panics on failure (test tool).
pub async fn serve(
    app: Router,
    use_tls: bool,
    port: u16,
) -> (tokio::task::JoinHandle<()>, String, Option<String>) {
    let service = app.into_make_service_with_connect_info::<SocketAddr>();
    let listener = TcpListener::bind(SocketAddr::from(([127, 0, 0, 1], port))).expect("bind");
    listener.set_nonblocking(true).expect("nonblocking");
    let port = listener.local_addr().expect("local addr").port();
    if use_tls {
        let m = tls::generate();
        let config =
            axum_server::tls_rustls::RustlsConfig::from_pem(m.cert_pem.into(), m.key_pem.into())
                .await
                .expect("tls config");
        let server = axum_server::from_tcp_rustls(listener, config).expect("tls server");
        let task = tokio::spawn(async move {
            let _ = server.serve(service).await;
        });
        (task, format!("https://127.0.0.1:{port}"), Some(m.ca_pem))
    } else {
        let server = axum_server::from_tcp(listener).expect("server");
        let task = tokio::spawn(async move {
            let _ = server.serve(service).await;
        });
        (task, format!("http://127.0.0.1:{port}"), None)
    }
}

pub fn base64_encode(text: &str) -> String {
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

pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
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
