//! Negotiate (SPNEGO) and NTLM over HTTP, the platform-independent part (security-sensitive).
//! Experimental until checked against a real server.
//!
//! - No pre-emptive header: the first request goes without `Authorization`; the server's
//!   `401` names the schemes. `Negotiate` is used whenever it is offered, whatever the header
//!   order; `NTLM` only when the server offers NTLM alone.
//! - Each `WWW-Authenticate` token of a later `401` is fed to the security context; its answer
//!   goes back as `Authorization: <scheme> <base64>`.
//! - The final response's token (mutual authentication) must complete the context, else the
//!   response is rejected (`finish`).
//! - The TLS channel binding (RFC 5929 `tls-server-end-point`) is passed on every step.
//! - Linux: GSSAPI, Kerberos through SPNEGO, the user's `kinit` cache (`gssapi.rs`).
//!   Windows: SSPI, `Negotiate`, or `NTLM` when the server offers only that (`sspi.rs`).
//!   Other platforms: not supported.
//! - No token, challenge or header value ever goes into an error message.
use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::services::ports::{AuthExchange, Authenticator};

use super::channel_binding::tls_server_end_point;

/// An HTTP auth scheme this module answers.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scheme {
    Negotiate,
    Ntlm,
}

impl Scheme {
    fn name(self) -> &'static str {
        match self {
            Scheme::Negotiate => "Negotiate",
            Scheme::Ntlm => "NTLM",
        }
    }
}

/// One client security context (GSSAPI or SSPI), for one handshake.
pub trait AuthContext: Send {
    /// One step. `input`: the server's token (`None` on the first step). `binding`: the
    /// channel binding application data. Returns the token to send, if any.
    fn step(
        &mut self,
        input: Option<&[u8]>,
        binding: Option<&[u8]>,
    ) -> Result<Option<Vec<u8>>, AppError>;
    /// Whether the context is established (for Kerberos: the server proved its identity).
    fn is_complete(&self) -> bool;
    /// Whether the context reports that it authenticated the server (mutual authentication).
    /// GSSAPI: always, else the step fails. SSPI: the flag it reports, which it also sets for
    /// NTLM, so this does not tell Kerberos from NTLM.
    fn mutual_auth(&self) -> bool;
}

/// Starts a context for `scheme` and the server `host`. `Ok(None)`: scheme not supported here.
pub type Start = fn(Scheme, &str) -> Result<Option<Box<dyn AuthContext>>, AppError>;

pub struct NegotiateAuthenticator {
    start: Start,
}

/// The platform's security contexts: GSSAPI on Linux, SSPI on Windows, none elsewhere.
#[cfg(target_os = "linux")]
const PLATFORM: Option<Start> = Some(super::gssapi::start);
#[cfg(windows)]
const PLATFORM: Option<Start> = Some(super::sspi::start);
#[cfg(not(any(target_os = "linux", windows)))]
const PLATFORM: Option<Start> = None;

impl NegotiateAuthenticator {
    /// The authenticator for this platform, or `NotImplemented`.
    pub fn new() -> Result<Self, AppError> {
        PLATFORM.map(Self::with_start).ok_or_else(|| {
            AppError::new(
                ErrorCode::NotImplemented,
                "Windows sign-in is not supported on this platform. Use a personal access token.",
            )
        })
    }

    pub fn with_start(start: Start) -> Self {
        NegotiateAuthenticator { start }
    }
}

impl Authenticator for NegotiateAuthenticator {
    fn begin(&self, host: &str) -> Result<Box<dyn AuthExchange>, AppError> {
        Ok(Box::new(NegotiateExchange {
            host: host.to_string(),
            start: self.start,
            binding: None,
            active: None,
        }))
    }
}

struct NegotiateExchange {
    host: String,
    start: Start,
    binding: Option<Vec<u8>>,
    active: Option<(Scheme, Box<dyn AuthContext>)>,
}

fn not_verified() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "The server did not prove its identity at Windows sign-in (mutual authentication failed).",
    )
}

/// The (scheme, token) pairs of one `WWW-Authenticate` value that this module answers. A value
/// may hold several challenges separated by commas.
fn challenges(value: &str) -> impl Iterator<Item = (Scheme, Option<&str>)> {
    value.split(',').filter_map(|part| {
        let part = part.trim();
        let (scheme, rest) = part
            .split_once([' ', '\t'])
            .map_or((part, ""), |(s, r)| (s, r.trim()));
        let scheme = if scheme.eq_ignore_ascii_case("negotiate") {
            Scheme::Negotiate
        } else if scheme.eq_ignore_ascii_case("ntlm") {
            Scheme::Ntlm
        } else {
            return None;
        };
        Some((scheme, (!rest.is_empty()).then_some(rest)))
    })
}

fn decode(token: &str) -> Result<Vec<u8>, AppError> {
    STANDARD.decode(token).map_err(|_| {
        AppError::new(
            ErrorCode::Auth,
            "The server sent an invalid Windows sign-in challenge.",
        )
    })
}

fn header(scheme: Scheme, token: &[u8]) -> Secret {
    Secret::new(format!("{} {}", scheme.name(), STANDARD.encode(token)))
}

impl AuthExchange for NegotiateExchange {
    /// `challenge`: all `WWW-Authenticate` values of the response, joined with `, ` (the
    /// transport does that), so the scheme is chosen from everything the server offers.
    fn next(&mut self, challenge: Option<&str>) -> Result<Option<Secret>, AppError> {
        // Nothing pre-emptive: the server names the scheme first.
        let Some(value) = challenge else {
            return Ok(None);
        };
        let offered: Vec<(Scheme, Option<&str>)> = challenges(value).collect();
        let binding = self.binding.as_deref();
        match &mut self.active {
            None => {
                // Negotiate (Kerberos first, mutual authentication) whenever it is offered,
                // whatever the order; NTLM only when the server offers NTLM alone.
                let offers = |s: Scheme| offered.iter().any(|(o, _)| *o == s);
                let scheme = if offers(Scheme::Negotiate) {
                    Scheme::Negotiate
                } else if offers(Scheme::Ntlm) {
                    Scheme::Ntlm
                } else {
                    return Ok(None);
                };
                // A token on the first challenge is not expected; the context starts without
                // input either way.
                let Some(mut context) = (self.start)(scheme, &self.host)? else {
                    // Only NTLM is offered and this platform has none (Linux: Kerberos only).
                    return Err(AppError::new(
                        ErrorCode::Auth,
                        "The server offers only NTLM for Windows sign-in, which this platform \
                         does not support. Ask the server administrator to enable Negotiate \
                         (Kerberos), or use a personal access token.",
                    ));
                };
                let out = context.step(None, binding)?;
                self.active = Some((scheme, context));
                Ok(out.map(|t| header(scheme, &t)))
            }
            Some((active, context)) => {
                let mine: Vec<Option<&str>> = offered
                    .iter()
                    .filter(|(s, _)| s == active)
                    .map(|(_, t)| *t)
                    .collect();
                // No token for our scheme (absent, or bare after a token was sent): refused.
                let Some(token) = mine.into_iter().flatten().next() else {
                    return Ok(None);
                };
                if context.is_complete() {
                    return Ok(None);
                }
                let out = context.step(Some(&decode(token)?), binding)?;
                Ok(out.map(|t| header(*active, &t)))
            }
        }
    }

    fn set_server_certificate(&mut self, der: &[u8]) {
        self.binding = tls_server_end_point(der);
    }

    fn finish(&mut self, values: &[String]) -> Result<(), AppError> {
        // The server answered without asking for credentials: nothing to verify.
        let Some((scheme, context)) = &mut self.active else {
            return Ok(());
        };
        let token = values
            .iter()
            .flat_map(|v| challenges(v))
            .find_map(|(s, t)| if s == *scheme { t } else { None });
        if let Some(token) = token {
            if !context.is_complete() {
                // A last token of our own (an SPNEGO MIC, say) has nowhere to go and is
                // dropped; what counts is whether the context is now established.
                let _ = context.step(Some(&decode(token)?), self.binding.as_deref())?;
            }
        }
        // Established is required; the mutual authentication flag is not checked. GSSAPI
        // (Kerberos only) fails its step without mutual authentication. With NTLM (SPNEGO
        // fallback, or the NTLM package) the server does not prove its identity, though SSPI
        // still reports the flag; that fallback is wanted, and there the server's identity
        // rests on TLS and the channel binding.
        if context.is_complete() {
            Ok(())
        } else {
            Err(not_verified())
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;

    /// Steps the fake contexts took with a channel binding.
    static SEEN: Mutex<Vec<String>> = Mutex::new(Vec::new());

    /// A fake two-leg mechanism: sends `c1`, expects `s1`, sends `c2`, expects `s2` (mutual).
    /// NTLM (any platform here) completes after `c2` with no server token.
    struct Fake {
        scheme: Scheme,
        step: u8,
    }

    impl AuthContext for Fake {
        fn step(
            &mut self,
            input: Option<&[u8]>,
            binding: Option<&[u8]>,
        ) -> Result<Option<Vec<u8>>, AppError> {
            // Only steps with a binding are recorded, so tests running in parallel without
            // one do not interfere.
            if let Some(binding) = binding {
                SEEN.lock().unwrap().push(format!(
                    "{:?} in={:?} cb={}",
                    self.scheme,
                    input.map(|i| String::from_utf8_lossy(i).to_string()),
                    binding.len()
                ));
            }
            let fail = || Err(AppError::new(ErrorCode::Auth, "fake: bad token"));
            match (self.step, input) {
                (0, None) => {
                    self.step = 1;
                    Ok(Some(b"c1".to_vec()))
                }
                (1, Some(b"s1")) => {
                    self.step = if self.scheme == Scheme::Ntlm { 3 } else { 2 };
                    Ok(Some(b"c2".to_vec()))
                }
                (2, Some(b"s2")) => {
                    self.step = 3;
                    Ok(None)
                }
                _ => fail(),
            }
        }

        fn is_complete(&self) -> bool {
            self.step == 3
        }

        fn mutual_auth(&self) -> bool {
            self.is_complete() && self.scheme == Scheme::Negotiate
        }
    }

    fn fake_start(scheme: Scheme, host: &str) -> Result<Option<Box<dyn AuthContext>>, AppError> {
        assert_eq!(host, "tfs.example.com");
        Ok(Some(Box::new(Fake { scheme, step: 0 })))
    }

    fn b64(s: &str) -> String {
        STANDARD.encode(s)
    }

    fn exchange() -> Box<dyn AuthExchange> {
        NegotiateAuthenticator::with_start(fake_start)
            .begin("tfs.example.com")
            .unwrap()
    }

    /// A platform without NTLM (Linux) facing a server that offers only NTLM says so.
    #[test]
    fn ntlm_only_server_without_ntlm_support_is_explained() {
        fn kerberos_only(
            scheme: Scheme,
            host: &str,
        ) -> Result<Option<Box<dyn AuthContext>>, AppError> {
            if scheme == Scheme::Ntlm {
                return Ok(None);
            }
            fake_start(scheme, host)
        }
        let mut ex = NegotiateAuthenticator::with_start(kerberos_only)
            .begin("tfs.example.com")
            .unwrap();
        let err = ex.next(Some("NTLM")).unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);
        assert!(err.message.contains("offers only NTLM"));
    }

    #[test]
    fn two_legs_then_mutual_token() {
        let mut ex = exchange();
        assert!(ex.next(None).unwrap().is_none());
        // Other schemes are skipped.
        assert!(ex.next(Some("Basic realm=\"x\"")).unwrap().is_none());
        let first = ex.next(Some("Negotiate, NTLM")).unwrap().unwrap();
        assert_eq!(first.expose(), format!("Negotiate {}", b64("c1")));
        // A challenge for the other scheme is ignored once a context runs.
        assert!(ex
            .next(Some(&format!("NTLM {}", b64("s1"))))
            .unwrap()
            .is_none());
        let second = ex
            .next(Some(&format!("Negotiate {}", b64("s1"))))
            .unwrap()
            .unwrap();
        assert_eq!(second.expose(), format!("Negotiate {}", b64("c2")));
        // Not established yet without the server's final token.
        assert_eq!(ex.finish(&[]).unwrap_err().code, ErrorCode::Auth);
        ex.finish(&[format!("Negotiate {}", b64("s2"))]).unwrap();
    }

    /// Negotiate whenever offered, in either order, alone or among other schemes, in one
    /// value or several joined; NTLM only when it is the only one.
    #[test]
    fn negotiate_is_preferred_whatever_the_order() {
        let negotiate = format!("Negotiate {}", b64("c1"));
        let ntlm = format!("NTLM {}", b64("c1"));
        for (offer, expected) in [
            ("NTLM, Negotiate", &negotiate),
            ("Negotiate, NTLM", &negotiate),
            ("NTLM, Basic realm=\"x\", negotiate", &negotiate),
            ("Basic realm=\"x\",NTLM", &ntlm),
            ("NTLM", &ntlm),
        ] {
            let header = exchange().next(Some(offer)).unwrap().unwrap();
            assert_eq!(header.expose(), expected, "{offer}");
        }
        assert!(exchange()
            .next(Some("Basic realm=\"x\""))
            .unwrap()
            .is_none());
    }

    #[test]
    fn wrong_mutual_token_is_rejected() {
        let mut ex = exchange();
        ex.next(Some("Negotiate")).unwrap().unwrap();
        ex.next(Some(&format!("Negotiate {}", b64("s1"))))
            .unwrap()
            .unwrap();
        let err = ex
            .finish(&[format!("Negotiate {}", b64("forged"))])
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);
        assert!(!err.message.contains(&b64("forged")), "{}", err.message);
        let mut ex = exchange();
        ex.next(Some("Negotiate")).unwrap().unwrap();
        assert_eq!(
            ex.finish(&["Negotiate !!!".to_string()]).unwrap_err().code,
            ErrorCode::Auth
        );
    }

    #[test]
    fn ntlm_completes_without_server_token_and_refusal_stops() {
        let mut ex = exchange();
        ex.next(Some("NTLM")).unwrap().unwrap();
        let second = ex
            .next(Some(&format!("ntlm {}", b64("s1"))))
            .unwrap()
            .unwrap();
        assert_eq!(second.expose(), format!("NTLM {}", b64("c2")));
        ex.finish(&[]).unwrap();
        // A bare scheme after a token: refused, nothing more to send.
        let mut ex = exchange();
        ex.next(Some("Negotiate")).unwrap().unwrap();
        assert!(ex.next(Some("Negotiate")).unwrap().is_none());
        // No challenge answered: the response is accepted as is.
        exchange().finish(&[]).unwrap();
    }

    #[test]
    fn channel_binding_reaches_every_step() {
        SEEN.lock().unwrap().clear();
        let mut ex = exchange();
        // A synthetic skeleton signed with sha256WithRSA: SHA-256, 32 bytes.
        let cert = [
            0x30, 0x15, 0x30, 0x02, 0x02, 0x00, 0x30, 0x0b, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86,
            0xf7, 0x0d, 0x01, 0x01, 0x0b, 0x03, 0x02, 0x00, 0x00,
        ];
        ex.set_server_certificate(&cert);
        ex.next(Some("Negotiate")).unwrap().unwrap();
        ex.next(Some(&format!("Negotiate {}", b64("s1"))))
            .unwrap()
            .unwrap();
        ex.finish(&[format!("Negotiate {}", b64("s2"))]).unwrap();
        let n = "tls-server-end-point:".len() + 32;
        assert_eq!(
            *SEEN.lock().unwrap(),
            [
                format!("Negotiate in=None cb={n}"),
                format!("Negotiate in=Some(\"s1\") cb={n}"),
                format!("Negotiate in=Some(\"s2\") cb={n}"),
            ]
        );
    }
}
