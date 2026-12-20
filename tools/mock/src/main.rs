//! `cargo run -p adomap-mock -- [--tls] [--pat TOKEN] [--bearer TOKEN] [--cors-origin ORIGIN]
//! [--print-requests] [--fixed-dates] [--throttle-first N] [--port N] [--scenario FILE]`: serve the scenario (the bundled one, or a
//! scenario JSON file of the same format) for manual runs and the extension's end-to-end test.
//! `--bearer`, `--cors-origin`, `--print-requests` and `--throttle-first` (answer the first N
//! requests with a 429 and `Retry-After: 1`) are dev and test options, off by default.
//! The scenario's dates are shifted so its newest change is today; `--fixed-dates` serves them
//! as written.
use adomap_mock::{MockServer, Options, SCENARIO};
use std::io::Write;

fn usage() -> ! {
    eprintln!(
        "usage: adomap-mock [--tls] [--pat TOKEN] [--bearer TOKEN] [--cors-origin ORIGIN] \
         [--print-requests] [--fixed-dates] [--throttle-first N] [--port N] [--scenario FILE]"
    );
    std::process::exit(2);
}

/// `scheme://host[:port]` with an http(s) scheme, as browsers send in `Origin`: no user info, no
/// path (not even `/`), no query or fragment.
fn is_origin(s: &str) -> bool {
    let Ok(uri) = s.parse::<axum::http::Uri>() else {
        return false;
    };
    let scheme_ok = matches!(uri.scheme_str(), Some("http" | "https"));
    let authority_ok = uri
        .authority()
        .is_some_and(|a| !a.as_str().contains('@') && !a.host().is_empty());
    let rest = s.split_once("://").map_or("", |(_, r)| r);
    scheme_ok && authority_ok && !rest.contains(['/', '?', '#'])
}

#[tokio::main]
async fn main() {
    let mut options = Options {
        fixed_dates: false,
        ..Options::default()
    };
    let mut port: u16 = 0;
    let mut scenario = SCENARIO.to_string();
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--tls" => options.tls = true,
            "--pat" => options.pat = Some(args.next().unwrap_or_else(|| usage())),
            "--bearer" => options.bearer = Some(args.next().unwrap_or_else(|| usage())),
            "--cors-origin" => {
                let origin = args.next().unwrap_or_else(|| usage());
                // One exact origin: `*` or a path would loosen what the flag is meant to allow.
                if !is_origin(&origin) {
                    eprintln!("--cors-origin takes one origin, e.g. http://localhost:5173");
                    std::process::exit(2);
                }
                options.cors_origin = Some(origin);
            }
            "--print-requests" => options.print_requests = true,
            "--fixed-dates" => options.fixed_dates = true,
            "--throttle-first" => {
                options.throttle_first = args
                    .next()
                    .and_then(|n| n.parse().ok())
                    .unwrap_or_else(|| usage())
            }
            "--port" => {
                port = args
                    .next()
                    .and_then(|p| p.parse().ok())
                    .unwrap_or_else(|| usage())
            }
            "--scenario" => {
                let path = args.next().unwrap_or_else(|| usage());
                scenario = std::fs::read_to_string(&path).unwrap_or_else(|e| {
                    eprintln!("cannot read {path}: {e}");
                    std::process::exit(2)
                });
            }
            _ => usage(),
        }
    }
    let mock = MockServer::start_on(&scenario, options, port).await;
    println!("listening on {}", mock.base_url);
    if let Some(pem) = &mock.ca_pem {
        println!("CA certificate (save as a .pem file and set it as the CA file):\n{pem}");
    }
    let _ = std::io::stdout().flush();
    let _ = tokio::signal::ctrl_c().await;
}

#[cfg(test)]
mod tests {
    use super::is_origin;

    #[test]
    fn cors_origin_is_one_exact_origin() {
        for ok in ["http://localhost:5173", "https://tfs.example.com"] {
            assert!(is_origin(ok), "{ok}");
        }
        for bad in [
            "*",
            "localhost:5173",
            "http://localhost:5173/",
            "http://localhost:5173/path",
            "http://localhost:5173?q",
            "http://user@localhost:5173",
            "file://x",
            "null",
        ] {
            assert!(!is_origin(bad), "{bad}");
        }
    }
}
