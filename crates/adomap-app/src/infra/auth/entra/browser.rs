//! The desktop app's browser sign-in (security-sensitive): the loopback listener that receives
//! the authorization code (RFC 8252 7.3).
//!
//! - A `std` listener bound to `127.0.0.1` on a port the OS picks; the redirect address is
//!   `http://127.0.0.1:<port>` (`identity::loopback_redirect`, RFC 8252 8.3), and the `Host`
//!   must be that too. Only connections from a loopback address are read.
//! - One request decides: the first `GET /` to this `Host` that carries the `state` given to
//!   the browser, once (compared in constant time). It ends the wait with its `code` or its
//!   `error`. Any other request (a wrong or missing `state`, a `favicon.ico`, another path,
//!   method or `Host`, a connection that sends nothing) is answered `404`/`400` and ignored,
//!   up to `MAX_STRAY_REQUESTS`.
//! - The reply is a short fixed page ("you can close this tab"), never an echo of the request,
//!   with `Content-Security-Policy: default-src 'none'`, `no-store` and `no-referrer`.
//! - Bounded: a deadline for the whole wait, which also cuts a connection short; per
//!   connection, a total time limit (`CONNECTION_TIMEOUT`, not only per read) and a size
//!   limit.
//! - Never traced or logged: the request holds the code and `state`.
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::{Duration, Instant};

use oauth2::url::form_urlencoded;
use sha2::{Digest, Sha256};

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;

use super::identity;

/// How long the user has to finish the sign-in in the browser.
pub const SIGN_IN_TIMEOUT: Duration = Duration::from_secs(5 * 60);
/// Requests other than the redirect that are answered and ignored before giving up.
const MAX_STRAY_REQUESTS: usize = 16;
/// Upper bound for the request line and headers.
const MAX_REQUEST_BYTES: usize = 16 * 1024;
/// Total time a connection has to send its request and take the reply.
const CONNECTION_TIMEOUT: Duration = Duration::from_secs(5);
/// Pause between two checks for a connection.
const ACCEPT_POLL: Duration = Duration::from_millis(100);
/// Upper bound for an authorization code.
const MAX_CODE_LEN: usize = 4096;

const DONE_PAGE: &str = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>adomap</title><p>Signed in. You can close this tab and return to adomap.</p></html>";
const FAILED_PAGE: &str = "<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><title>adomap</title><p>The sign-in did not finish. You can close this tab and return to adomap.</p></html>";

fn listen_error() -> AppError {
    AppError::new(
        ErrorCode::Network,
        "Could not listen on this computer for the browser sign-in.",
    )
}

fn timed_out() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "The browser sign-in was not finished in time. Try again, or select Refresh to sign in with a code instead.",
    )
}

fn bad_redirect() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "The browser sign-in came back without a valid answer. Try again.",
    )
}

/// The listener for one browser sign-in, on `127.0.0.1` and a port the OS picks.
pub fn listen() -> Result<(TcpListener, u16), AppError> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|_| listen_error())?;
    let port = listener.local_addr().map_err(|_| listen_error())?.port();
    listener.set_nonblocking(true).map_err(|_| listen_error())?;
    Ok((listener, port))
}

/// One request as read: method, path, query and `Host`.
struct Request {
    method: String,
    path: String,
    query: String,
    host: String,
}

/// The time left until `until`, or `None` once it has passed.
fn left(until: Instant) -> Option<Duration> {
    until
        .checked_duration_since(Instant::now())
        .filter(|d| !d.is_zero())
}

/// Reads one request's line and headers (no body) before `until`, or `None` when it is
/// incomplete by then, too long or not HTTP/1.x. Each read waits only for the time left, so a
/// client that trickles bytes cannot hold the listener past `until`.
fn read_request(stream: &mut TcpStream, until: Instant) -> Option<Request> {
    let mut data = Vec::new();
    let mut buf = [0u8; 2048];
    while !data.windows(4).any(|w| w == b"\r\n\r\n") {
        stream.set_read_timeout(Some(left(until)?)).ok()?;
        let n = stream.read(&mut buf).ok()?;
        if n == 0 || data.len() + n > MAX_REQUEST_BYTES {
            return None;
        }
        data.extend_from_slice(&buf[..n]);
    }
    let text = std::str::from_utf8(&data).ok()?;
    let mut lines = text.split("\r\n");
    let mut line = lines.next()?.split(' ');
    let (method, target, version) = (line.next()?, line.next()?, line.next()?);
    if line.next().is_some() || !version.starts_with("HTTP/1.") || !target.starts_with('/') {
        return None;
    }
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    let host = lines
        .take_while(|l| !l.is_empty())
        .filter_map(|l| l.split_once(':'))
        .find(|(name, _)| name.trim().eq_ignore_ascii_case("host"))
        .map(|(_, value)| value.trim().to_ascii_lowercase())
        .unwrap_or_default();
    Some(Request {
        method: method.to_string(),
        path: path.to_string(),
        query: query.to_string(),
        host,
    })
}

/// Sends the fixed page, given the time left until `until`.
fn reply(stream: &mut TcpStream, until: Instant, status: &str, page: &str) {
    let Some(time) = left(until) else {
        return;
    };
    if stream.set_write_timeout(Some(time)).is_err() {
        return;
    }
    let response = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nCache-Control: no-store\r\nContent-Security-Policy: default-src 'none'\r\nReferrer-Policy: no-referrer\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{page}",
        page.len()
    );
    // The browser may have gone: nothing to do about it.
    let _ = stream.write_all(response.as_bytes());
    let _ = stream.flush();
}

/// Equal without leaking where they differ (the digests are compared in full).
fn same(a: &str, b: &str) -> bool {
    let (a, b) = (Sha256::digest(a.as_bytes()), Sha256::digest(b.as_bytes()));
    a.iter()
        .zip(b.iter())
        .fold(0u8, |acc, (x, y)| acc | (x ^ y))
        == 0
}

/// What a redirect's query says for this sign-in: `None` unless it carries `state` exactly
/// once (not this sign-in's answer, whatever else it says: the wait goes on). Else its
/// authorization code, or the error it carries; each parameter at most once.
pub fn callback_code(query: &str, state: &Secret) -> Option<Result<Secret, AppError>> {
    let mut code = None;
    let mut error = None;
    let mut description = None;
    let mut states = Vec::new();
    let mut repeated = false;
    for (name, value) in form_urlencoded::parse(query.as_bytes()) {
        let slot = match name.as_ref() {
            "code" => &mut code,
            "state" => {
                states.push(value.into_owned());
                continue;
            }
            "error" => &mut error,
            "error_description" => &mut description,
            _ => continue,
        };
        repeated |= slot.replace(value.into_owned()).is_some();
    }
    // Checked first: an answer without this sign-in's `state` is not this sign-in's.
    match states.as_slice() {
        [got] if same(got, state.expose()) => {}
        _ => return None,
    }
    Some(code_of(code, error, description.as_deref(), repeated))
}

/// The code or the error of this sign-in's redirect.
fn code_of(
    code: Option<String>,
    error: Option<String>,
    description: Option<&str>,
    repeated: bool,
) -> Result<Secret, AppError> {
    if repeated {
        return Err(bad_redirect());
    }
    if let Some(error) = error {
        return Err(identity::redirect_error(&error, description));
    }
    match code {
        Some(code)
            if !code.is_empty()
                && code.len() <= MAX_CODE_LEN
                && code.bytes().all(|b| b.is_ascii_graphic()) =>
        {
            Ok(Secret::new(code))
        }
        _ => Err(bad_redirect()),
    }
}

/// Waits on `listener` (from `listen`, on `port`) until the redirect comes or `deadline`
/// passes. Returns the authorization code. Blocking: run it on a thread of its own.
pub fn wait_for_code(
    listener: &TcpListener,
    port: u16,
    state: &Secret,
    deadline: Instant,
) -> Result<Secret, AppError> {
    wait(listener, port, state, deadline, CONNECTION_TIMEOUT)
}

/// `wait_for_code`, each connection given at most `per_connection` (and never past
/// `deadline`).
fn wait(
    listener: &TcpListener,
    port: u16,
    state: &Secret,
    deadline: Instant,
    per_connection: Duration,
) -> Result<Secret, AppError> {
    let host = identity::loopback_host(port);
    let mut strays = 0;
    loop {
        if Instant::now() >= deadline {
            return Err(timed_out());
        }
        let (mut stream, peer) = match listener.accept() {
            Ok(accepted) => accepted,
            Err(e) if e.kind() == ErrorKind::WouldBlock || e.kind() == ErrorKind::Interrupted => {
                std::thread::sleep(ACCEPT_POLL);
                continue;
            }
            Err(_) => return Err(listen_error()),
        };
        if !peer.ip().is_loopback() {
            continue;
        }
        // The whole connection, reply included, ends by `until`.
        let until = deadline.min(Instant::now() + per_connection);
        let request = if stream.set_nonblocking(false).is_ok() {
            read_request(&mut stream, until)
        } else {
            None
        };
        match request {
            Some(r) if r.method == "GET" && r.path == "/" && r.host == host => {
                match callback_code(&r.query, state) {
                    Some(result) => {
                        let (status, page) = if result.is_ok() {
                            ("200 OK", DONE_PAGE)
                        } else {
                            ("400 Bad Request", FAILED_PAGE)
                        };
                        reply(&mut stream, until, status, page);
                        return result;
                    }
                    // Not this sign-in's answer: ignored like any other stray request.
                    None => reply(&mut stream, until, "400 Bad Request", FAILED_PAGE),
                }
            }
            Some(r) if r.method == "GET" && r.host == host => {
                reply(&mut stream, until, "404 Not Found", FAILED_PAGE);
            }
            Some(_) => reply(&mut stream, until, "400 Bad Request", FAILED_PAGE),
            None => {}
        }
        strays += 1;
        if strays >= MAX_STRAY_REQUESTS {
            return Err(bad_redirect());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Sends `request` to the listener on `port` and returns the reply.
    fn send(port: u16, request: &str) -> String {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        stream.write_all(request.as_bytes()).unwrap();
        let mut reply = String::new();
        let _ = stream.read_to_string(&mut reply);
        reply
    }

    fn get(port: u16, target: &str, host: &str) -> String {
        send(
            port,
            &format!("GET {target} HTTP/1.1\r\nHost: {host}\r\nAccept: text/html\r\n\r\n"),
        )
    }

    /// The redirect's `Host`.
    fn loopback(port: u16) -> String {
        format!("127.0.0.1:{port}")
    }

    /// Runs `wait` on a thread (a 10 s deadline, `per_connection` each) while `client` sends
    /// requests; returns both results.
    fn run_with(
        state: &str,
        per_connection: Duration,
        client: impl FnOnce(u16) -> Vec<String>,
    ) -> (Result<Secret, AppError>, Vec<String>) {
        let (listener, port) = listen().unwrap();
        let state = Secret::new(state);
        let waiter = std::thread::spawn(move || {
            wait(
                &listener,
                port,
                &state,
                Instant::now() + Duration::from_secs(10),
                per_connection,
            )
        });
        let replies = client(port);
        (waiter.join().unwrap(), replies)
    }

    fn run(
        state: &str,
        client: impl FnOnce(u16) -> Vec<String>,
    ) -> (Result<Secret, AppError>, Vec<String>) {
        run_with(state, CONNECTION_TIMEOUT, client)
    }

    const STATE: &str = "synthetic0state0AbCdEfGh_-";

    #[test]
    fn the_redirect_with_the_state_gives_the_code_and_a_fixed_page() {
        let (result, replies) = run(STATE, |port| {
            vec![
                get(port, "/favicon.ico", &loopback(port)),
                get(port, "/", &format!("evil.example.test:{port}")),
                send(port, "POST / HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n"),
                // The redirect is to 127.0.0.1, so `localhost` is another host.
                get(
                    port,
                    &format!("/?code=synthetic0code&state={STATE}"),
                    &format!("localhost:{port}"),
                ),
                get(
                    port,
                    &format!("/?code=synthetic0code&state={STATE}&session_state=x"),
                    &loopback(port),
                ),
            ]
        });
        assert_eq!(result.unwrap().expose(), "synthetic0code");
        assert!(replies[0].starts_with("HTTP/1.1 404"));
        assert!(replies[1].starts_with("HTTP/1.1 400"));
        assert!(replies[2].starts_with("HTTP/1.1 400"));
        assert!(replies[3].starts_with("HTTP/1.1 400"));
        let done = &replies[4];
        assert!(done.starts_with("HTTP/1.1 200 OK\r\n"), "{done}");
        assert!(done.contains("You can close this tab"));
        assert!(done.contains("Content-Security-Policy: default-src 'none'"));
        assert!(done.contains("Cache-Control: no-store"));
        assert!(!done.contains("synthetic0code") && !done.contains(STATE));
    }

    /// A request without this sign-in's `state` (wrong, missing, given twice) is a stray: it
    /// is refused and the wait goes on, so the real redirect still ends it.
    #[test]
    fn a_wrong_or_missing_state_is_refused_and_the_wait_goes_on() {
        let strays = [
            "/?code=synthetic0forged&state=synthetic0state0other00".to_string(),
            "/?code=synthetic0forged".to_string(),
            "/?error=access_denied&error_description=AADSTS50020".to_string(),
            format!("/?code=synthetic0forged&state={STATE}&state={STATE}"),
        ];
        let (result, replies) = run(STATE, |port| {
            let mut replies: Vec<String> = strays
                .iter()
                .map(|target| get(port, target, &loopback(port)))
                .collect();
            replies.push(get(
                port,
                &format!("/?code=synthetic0code&state={STATE}"),
                &loopback(port),
            ));
            replies
        });
        assert_eq!(result.unwrap().expose(), "synthetic0code");
        for reply in &replies[..strays.len()] {
            assert!(reply.starts_with("HTTP/1.1 400"), "{reply}");
            assert!(reply.contains("did not finish") && !reply.contains("synthetic0forged"));
        }
        assert!(replies[strays.len()].starts_with("HTTP/1.1 200"));
    }

    /// With this sign-in's `state`, a malformed answer ends the wait with an error.
    #[test]
    fn the_right_state_with_a_bad_answer_ends_the_wait() {
        for target in [
            format!("/?code=a&code=b&state={STATE}"),
            format!("/?state={STATE}"),
            format!("/?code=bad%0Acode&state={STATE}"),
        ] {
            let (result, replies) = run(STATE, |port| vec![get(port, &target, &loopback(port))]);
            let err = result.unwrap_err();
            assert_eq!(err.code, ErrorCode::Auth, "{target}");
            assert!(err.message.contains("without a valid answer"), "{target}");
            assert!(replies[0].starts_with("HTTP/1.1 400"), "{target}");
            assert!(replies[0].contains("did not finish"), "{target}");
        }
    }

    #[test]
    fn an_error_answer_is_mapped_by_code_and_never_echoed() {
        let (result, replies) = run(STATE, |port| {
            vec![get(
                port,
                &format!("/?error=access_denied&error_description=AADSTS50020%3A+%3Cscript%3Esomeone%40example.test&state={STATE}"),
                &loopback(port),
            )]
        });
        let err = result.unwrap_err();
        assert_eq!(err.message, identity::personal_account_error().message);
        assert!(!replies[0].contains("script") && !replies[0].contains("example.test"));
        let declined = callback_code(
            &format!("error=access_denied&error_description=AADSTS65004%3A+text&state={STATE}"),
            &Secret::new(STATE),
        )
        .unwrap()
        .unwrap_err();
        assert!(declined.message.contains("declined") && declined.message.contains("AADSTS65004"));
        assert!(!declined.message.contains("text"));
        // Without this sign-in's state, an error answer is not this sign-in's.
        assert!(callback_code("error=access_denied", &Secret::new(STATE)).is_none());
    }

    #[test]
    fn the_wait_ends_at_the_deadline_and_after_too_many_stray_requests() {
        let (listener, port) = listen().unwrap();
        let err = wait_for_code(&listener, port, &Secret::new(STATE), Instant::now()).unwrap_err();
        assert!(err.message.contains("not finished in time"));
        let (result, _) = run(STATE, |port| {
            (0..MAX_STRAY_REQUESTS)
                .map(|i| {
                    let target = if i % 2 == 0 {
                        "/other"
                    } else {
                        "/?code=x&state=y"
                    };
                    get(port, target, &loopback(port))
                })
                .collect()
        });
        assert_eq!(result.unwrap_err().code, ErrorCode::Auth);
    }

    /// Opens a connection to `port` that sends a request's first line, then one header byte
    /// every 50 ms for `trickle` (each read gets a byte well within any read timeout), then
    /// hangs up.
    fn slow_client(port: u16, trickle: Duration) -> std::thread::JoinHandle<()> {
        let mut stream = TcpStream::connect(("127.0.0.1", port)).unwrap();
        std::thread::spawn(move || {
            let start = Instant::now();
            let _ = stream
                .write_all(format!("GET / HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\n").as_bytes());
            while start.elapsed() < trickle {
                if stream.write_all(b"x").is_err() {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        })
    }

    /// A connection that keeps sending a little cannot hold the wait past its deadline.
    #[test]
    fn a_trickling_connection_is_cut_at_the_deadline() {
        let (listener, port) = listen().unwrap();
        let client = slow_client(port, Duration::from_secs(4));
        let start = Instant::now();
        let err = wait_for_code(
            &listener,
            port,
            &Secret::new(STATE),
            start + Duration::from_millis(600),
        )
        .unwrap_err();
        assert!(err.message.contains("not finished in time"));
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "{:?}",
            start.elapsed()
        );
        client.join().unwrap();
    }

    /// Each connection has a total time limit, not only one per read: a trickling connection
    /// is dropped after it, and the redirect queued behind it is still read.
    #[test]
    fn each_connection_has_a_total_time_limit() {
        let mut waited = Duration::ZERO;
        let (result, replies) = run_with(STATE, Duration::from_millis(300), |port| {
            let slow = slow_client(port, Duration::from_secs(4));
            std::thread::sleep(Duration::from_millis(50));
            let sent = Instant::now();
            let reply = get(
                port,
                &format!("/?code=synthetic0code&state={STATE}"),
                &loopback(port),
            );
            waited = sent.elapsed();
            slow.join().unwrap();
            vec![reply]
        });
        assert_eq!(result.unwrap().expose(), "synthetic0code");
        assert!(replies[0].starts_with("HTTP/1.1 200"));
        // Answered well before the slow client would have stopped on its own.
        assert!(waited < Duration::from_secs(2), "{waited:?}");
    }

    #[test]
    fn the_listener_is_on_the_loopback_address() {
        let (listener, _) = listen().unwrap();
        assert!(listener.local_addr().unwrap().ip().is_loopback());
        assert!(listener.local_addr().unwrap().is_ipv4());
    }
}
