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

/// Days since 1970-01-01 of a proleptic Gregorian date (Hinnant's algorithm).
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

/// Inverse of `days_from_civil`: (year, month, day).
fn civil_from_days(z: i64) -> (i64, i64, i64) {
    let z = z + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}

/// The `YYYY-MM-DD` start of an ISO 8601 text as days since the epoch.
fn iso_days(s: &str) -> Option<i64> {
    let b = s.get(..10)?;
    let (y, m, d) = (b.get(..4)?, b.get(5..7)?, b.get(8..10)?);
    if &b[4..5] != "-" || &b[7..8] != "-" {
        return None;
    }
    Some(days_from_civil(
        y.parse().ok()?,
        m.parse().ok()?,
        d.parse().ok()?,
    ))
}

/// Seconds since the epoch of `YYYY-MM-DDTHH:MM:SS...` (the time part is read as UTC: a fraction
/// or zone after it is ignored, so scenario dates must be written in UTC); a bare date counts as midnight.
pub fn iso_secs(s: &str) -> Option<i64> {
    let days = iso_days(s)?;
    let t = s.get(11..19).unwrap_or("00:00:00");
    let (h, m, sec) = (t.get(..2)?, t.get(3..5)?, t.get(6..8)?);
    Some(
        days * 86_400
            + h.parse::<i64>().ok()? * 3_600
            + m.parse::<i64>().ok()? * 60
            + sec.parse::<i64>().ok()?,
    )
}

/// `s` with its date moved by `days`; the rest of the text is kept. Unparsable text is unchanged.
pub fn shift_iso(s: &str, days: i64) -> String {
    let Some(d) = iso_days(s) else {
        return s.to_string();
    };
    let (y, m, day) = civil_from_days(d + days);
    format!("{y:04}-{m:02}-{day:02}{}", &s[10..])
}
