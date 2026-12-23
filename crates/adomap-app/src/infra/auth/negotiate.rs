//! Linux (GSSAPI) is experimental until verified against a real server; never include tokens, challenges, or header values in error messages.

use base64::engine::general_purpose::STANDARD;
use base64::Engine;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::domain::settings::check_kerberos_spn_host;
use crate::services::ports::{AuthExchange, Authenticator};

use super::channel_binding::tls_server_end_point;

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

pub trait AuthContext: Send {
    fn step(
        &mut self,
        input: Option<&[u8]>,
        binding: Option<&[u8]>,
    ) -> Result<Option<Vec<u8>>, AppError>;
    fn is_complete(&self) -> bool;
    fn mutual_auth(&self) -> bool;
}

/// Platform auth context constructor; the third argument is the optional Kerberos SPN override.
pub type Start = fn(Scheme, &str, Option<&str>) -> Result<Option<Box<dyn AuthContext>>, AppError>;

pub struct NegotiateAuthenticator {
    start: Start,
    spn: Option<String>,
}

#[cfg(target_os = "linux")]
const PLATFORM: Option<Start> = Some(super::gssapi::start);
#[cfg(windows)]
const PLATFORM: Option<Start> = Some(super::sspi::start);
#[cfg(not(any(target_os = "linux", windows)))]
const PLATFORM: Option<Start> = None;

impl NegotiateAuthenticator {
    pub fn new(spn: Option<String>) -> Result<Self, AppError> {
        PLATFORM
            .map(|start| Self::with_start(start, spn))
            .ok_or_else(|| {
                AppError::new(
                ErrorCode::NotImplemented,
                "Sign-in without a token is not supported on this platform. Use a personal access token.",
            )
            })
    }

    pub fn with_start(start: Start, spn: Option<String>) -> Self {
        NegotiateAuthenticator { start, spn }
    }
}

impl Authenticator for NegotiateAuthenticator {
    fn begin(&self, host: &str) -> Result<Box<dyn AuthExchange>, AppError> {
        if let Some(spn) = &self.spn {
            // Re-check against the host the transport actually connects to, in case it differs from settings.
            check_kerberos_spn_host(spn, host)?;
        }
        Ok(Box::new(NegotiateExchange {
            host: host.to_string(),
            spn: self.spn.clone(),
            start: self.start,
            binding: None,
            active: None,
        }))
    }
}

struct NegotiateExchange {
    host: String,
    spn: Option<String>,
    start: Start,
    binding: Option<Vec<u8>>,
    active: Option<(Scheme, Box<dyn AuthContext>)>,
}

fn not_verified() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "The server did not prove its identity during sign-in (mutual authentication failed).",
    )
}

fn refused() -> AppError {
    AppError::new(
        ErrorCode::Auth,
        "The server did not accept the credentials.",
    )
}

const CHECK_SPN: &str = "A Kerberos SPN is set in the app's Settings. \
                         One thing to check is that it is correct and registered in the domain.";

fn explain(mut err: AppError, has_spn: bool) -> AppError {
    if has_spn && err.code == ErrorCode::Auth {
        err.message = format!("{} {CHECK_SPN}", err.message);
    }
    err
}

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
            "The server sent an invalid sign-in challenge.",
        )
    })
}

fn header(scheme: Scheme, token: &[u8]) -> Secret {
    Secret::new(format!("{} {}", scheme.name(), STANDARD.encode(token)))
}

impl AuthExchange for NegotiateExchange {
    fn next(&mut self, challenge: Option<&str>) -> Result<Option<Secret>, AppError> {
        // Nothing pre-emptive: the server names the scheme first.
        let Some(value) = challenge else {
            return Ok(None);
        };
        let offered: Vec<(Scheme, Option<&str>)> = challenges(value).collect();
        let binding = self.binding.as_deref();
        let has_spn = self.spn.is_some();
        let explain = |e| explain(e, has_spn);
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
                if scheme == Scheme::Ntlm && self.spn.is_some() {
                    return Err(AppError::new(
                        ErrorCode::Auth,
                        "The server offers only NTLM, which cannot be used while a Kerberos SPN is set. Clear the Kerberos SPN in Settings, or ask your server administrator to enable Kerberos (Negotiate).",
                    ));
                }
                // First challenge carries no token; start context without input.
                let started = (self.start)(scheme, &self.host, self.spn.as_deref());
                let Some(mut context) = started.map_err(explain)? else {
                    return Err(AppError::new(
                        ErrorCode::Auth,
                        "The server offers only NTLM, which this platform does not support. Ask your server administrator to enable Kerberos (Negotiate), or use a personal access token.",
                    ));
                };
                let out = context.step(None, binding).map_err(explain)?;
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
                    return if has_spn && !context.is_complete() {
                        Err(explain(refused()))
                    } else {
                        Ok(None)
                    };
                };
                if context.is_complete() {
                    return Ok(None);
                }
                let out = context
                    .step(Some(&decode(token)?), binding)
                    .map_err(explain)?;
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
                context
                    .step(Some(&decode(token)?), self.binding.as_deref())
                    .map_err(|e| explain(e, self.spn.is_some()))?;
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
    use adomap_core::azure_devops::request::redact;

    static SEEN: Mutex<Vec<String>> = Mutex::new(Vec::new());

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

    fn fake_start(
        scheme: Scheme,
        host: &str,
        spn: Option<&str>,
    ) -> Result<Option<Box<dyn AuthContext>>, AppError> {
        assert_eq!(host, "tfs.example.com");
        assert_eq!(spn, None);
        Ok(Some(Box::new(Fake { scheme, step: 0 })))
    }

    fn b64(s: &str) -> String {
        STANDARD.encode(s)
    }

    fn exchange() -> Box<dyn AuthExchange> {
        NegotiateAuthenticator::with_start(fake_start, None)
            .begin("tfs.example.com")
            .unwrap()
    }

    #[test]
    fn ntlm_only_server_without_ntlm_support_is_explained() {
        fn kerberos_only(
            scheme: Scheme,
            host: &str,
            spn: Option<&str>,
        ) -> Result<Option<Box<dyn AuthContext>>, AppError> {
            if scheme == Scheme::Ntlm {
                return Ok(None);
            }
            fake_start(scheme, host, spn)
        }
        let mut ex = NegotiateAuthenticator::with_start(kerberos_only, None)
            .begin("tfs.example.com")
            .unwrap();
        let err = ex.next(Some("NTLM")).unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);
        assert!(err.message.contains("offers only NTLM"));
        assert!(err.message.contains("Kerberos (Negotiate)"));
        assert_eq!(redact(&err.message), err.message);
    }

    #[test]
    fn failures_mention_the_spn_only_when_one_is_set() {
        fn no_credentials(
            _: Scheme,
            _: &str,
            _: Option<&str>,
        ) -> Result<Option<Box<dyn AuthContext>>, AppError> {
            Err(AppError::new(
                ErrorCode::Auth,
                "Windows sign-in failed (synthetic, 0x8009030e).",
            ))
        }
        fn starts(
            scheme: Scheme,
            _: &str,
            _: Option<&str>,
        ) -> Result<Option<Box<dyn AuthContext>>, AppError> {
            Ok(Some(Box::new(Fake { scheme, step: 0 })))
        }
        let spn = "HTTP/tfs01.example.com";
        let begin = |start: Start, set: bool| {
            NegotiateAuthenticator::with_start(start, set.then(|| spn.to_string()))
                .begin("tfs.example.com")
                .unwrap()
        };
        let plain = begin(no_credentials, false)
            .next(Some("Negotiate"))
            .unwrap_err();
        assert!(!plain.message.contains("SPN"), "{}", plain.message);
        let start = begin(no_credentials, true)
            .next(Some("Negotiate"))
            .unwrap_err();
        assert!(
            start.message.starts_with(&plain.message),
            "{}",
            start.message
        );

        let bad = format!("Negotiate {}", b64("bad"));
        let mut ex = begin(starts, true);
        ex.next(Some("Negotiate")).unwrap().unwrap();
        let step = ex.next(Some(&bad)).unwrap_err();
        let mut ex = begin(starts, true);
        ex.next(Some("Negotiate")).unwrap().unwrap();
        let finish = ex.finish(&[bad]).unwrap_err();
        let mut ex = begin(starts, true);
        ex.next(Some("Negotiate")).unwrap().unwrap();
        let refused = ex.next(Some("Negotiate, NTLM")).unwrap_err();
        assert!(refused
            .message
            .starts_with("The server did not accept the credentials."));
        let mut ex = begin(starts, true);
        ex.next(Some("Negotiate")).unwrap().unwrap();
        for token in ["s1", "s2"] {
            ex.next(Some(&format!("Negotiate {}", b64(token)))).unwrap();
        }
        assert!(ex.next(Some("Negotiate")).unwrap().is_none());
        for err in [start, step, finish, refused] {
            assert_eq!(err.code, ErrorCode::Auth);
            assert!(err.message.contains("Kerberos SPN"), "{}", err.message);
            assert!(!err.message.contains(spn), "{}", err.message);
            assert_eq!(redact(&err.message), err.message);
        }
    }

    #[test]
    fn spn_override_reaches_negotiate_only() {
        fn with_spn(
            scheme: Scheme,
            host: &str,
            spn: Option<&str>,
        ) -> Result<Option<Box<dyn AuthContext>>, AppError> {
            assert_eq!(scheme, Scheme::Negotiate);
            assert_eq!(spn, Some("HTTP/tfs01.example.com"));
            fake_start(scheme, host, None)
        }
        let auth =
            NegotiateAuthenticator::with_start(with_spn, Some("HTTP/tfs01.example.com".into()));
        for offer in ["Negotiate", "NTLM, Negotiate"] {
            let mut ex = auth.begin("tfs.example.com").unwrap();
            assert!(ex.next(Some(offer)).unwrap().is_some(), "{offer}");
        }
        let err = auth
            .begin("tfs.example.com")
            .unwrap()
            .next(Some("NTLM"))
            .unwrap_err();
        assert_eq!(err.code, ErrorCode::Auth);
        for other in ["tfs.other.org", "127.0.0.1"] {
            let err = auth.begin(other).err().unwrap();
            assert_eq!(err.code, ErrorCode::InvalidInput, "{other}");
        }
    }

    #[test]
    fn two_legs_then_mutual_token() {
        let mut ex = exchange();
        assert!(ex.next(None).unwrap().is_none());
        assert!(ex.next(Some("Basic realm=\"x\"")).unwrap().is_none());
        let first = ex.next(Some("Negotiate, NTLM")).unwrap().unwrap();
        assert_eq!(first.expose(), format!("Negotiate {}", b64("c1")));
        assert!(ex
            .next(Some(&format!("NTLM {}", b64("s1"))))
            .unwrap()
            .is_none());
        let second = ex
            .next(Some(&format!("Negotiate {}", b64("s1"))))
            .unwrap()
            .unwrap();
        assert_eq!(second.expose(), format!("Negotiate {}", b64("c2")));
        assert_eq!(ex.finish(&[]).unwrap_err().code, ErrorCode::Auth);
        ex.finish(&[format!("Negotiate {}", b64("s2"))]).unwrap();
    }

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
        let mut ex = exchange();
        ex.next(Some("Negotiate")).unwrap().unwrap();
        assert!(ex.next(Some("Negotiate")).unwrap().is_none());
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
