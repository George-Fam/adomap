use std::net::{SocketAddr, TcpListener};

use axum::Router;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use crate::tls;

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
    STANDARD.encode(text)
}

pub fn base64_decode(s: &str) -> Option<Vec<u8>> {
    STANDARD.decode(s).ok()
}

// Hinnant's algorithm: days since 1970-01-01.
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let doy = (153 * (if m > 2 { m - 3 } else { m + 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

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

// Fractions and timezone offsets are ignored, so scenario dates must be written in UTC.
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

pub fn shift_iso(s: &str, days: i64) -> String {
    let Some(d) = iso_days(s) else {
        return s.to_string();
    };
    let (y, m, day) = civil_from_days(d + days);
    format!("{y:04}-{m:02}-{day:02}{}", &s[10..])
}
