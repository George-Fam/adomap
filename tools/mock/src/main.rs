//! `cargo run -p adomap-mock -- [--tls] [--pat TOKEN] [--port N]`: serve the scenario for manual runs.
use adomap_mock::{MockServer, Options, SCENARIO};

fn usage() -> ! {
    eprintln!("usage: adomap-mock [--tls] [--pat TOKEN] [--port N]");
    std::process::exit(2);
}

#[tokio::main]
async fn main() {
    let mut options = Options::default();
    let mut port: u16 = 0;
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--tls" => options.tls = true,
            "--pat" => options.pat = Some(args.next().unwrap_or_else(|| usage())),
            "--port" => {
                port = args
                    .next()
                    .and_then(|p| p.parse().ok())
                    .unwrap_or_else(|| usage())
            }
            _ => usage(),
        }
    }
    let mock = MockServer::start_on(SCENARIO, options, port).await;
    println!("listening on {}", mock.base_url);
    if let Some(pem) = &mock.ca_pem {
        println!("CA certificate (save as a .pem file and set it as the CA file):\n{pem}");
    }
    let _ = tokio::signal::ctrl_c().await;
}
