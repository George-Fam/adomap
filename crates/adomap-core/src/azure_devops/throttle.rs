//! Throttling rules every transport applies, through `request::execute`
//! (<https://learn.microsoft.com/en-us/azure/devops/integrate/concepts/rate-limits>).
//!
//! - A `429`, or a `503` with a valid `Retry-After`, is a throttled answer. `execute` waits
//!   `Retry-After` (seconds or an HTTP date), or a backoff with jitter when it is absent, and
//!   sends again, at most `MAX_ATTEMPTS` sends in all. A wait over `MAX_RETRY_WAIT` is not
//!   made: the request fails at once with the server's figure (`throttled_error`).
//! - Every request a transport may send is safe to repeat: `GET`, `OPTIONS`, and `POST` only to
//!   the WIQL and `workitemsbatch` queries (`check_allowed`). `retryable` says so explicitly.
//! - A `2xx` with `X-RateLimit-Delay` (the server delayed it) or a low `X-RateLimit-Remaining`
//!   is followed by a short pause (`pace`) before the next request of that caller.
//! - No clock or timer here: the host gives the current time and the sleep
//!   (`SendAuthenticated::now_unix_ms` and `sleep`), so the tests never wait.
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use crate::domain::error::{AppError, ErrorCode};

/// Sends of one request in all, the first included, while the server throttles it.
pub const MAX_ATTEMPTS: usize = 3;
/// The longest wait before a new attempt. A longer `Retry-After` fails the request at once.
pub const MAX_RETRY_WAIT: Duration = Duration::from_secs(60);
/// The backoff without `Retry-After`: this, doubled after each attempt, plus up to
/// `MAX_JITTER` (so concurrent requests do not come back together).
const BASE_BACKOFF: Duration = Duration::from_secs(2);
const MAX_JITTER_MS: u64 = 1000;
/// The longest pause after a delayed `2xx` (`X-RateLimit-Delay`).
const MAX_PACE: Duration = Duration::from_secs(5);
/// The pause after a `2xx` with a low `X-RateLimit-Remaining`.
const LOW_REMAINING_PACE: Duration = Duration::from_secs(1);
/// Without `X-RateLimit-Limit`: "low" is at most this many units left (10% of the 200 TSTU
/// Azure DevOps Services documents).
const LOW_REMAINING: f64 = 20.0;

/// The throttling headers of a response, as received. Each host reads the header names in
/// `RateHeaders::NAMES`; parsing is here.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RateHeaders {
    /// `Retry-After`: seconds, or an HTTP date.
    pub retry_after: Option<String>,
    /// `X-RateLimit-Remaining`: units left before the server delays requests.
    pub remaining: Option<String>,
    /// `X-RateLimit-Limit`: units allowed in the window.
    pub limit: Option<String>,
    /// `X-RateLimit-Delay`: seconds the server delayed this request.
    pub delay: Option<String>,
}

impl RateHeaders {
    /// The header names read, in the order of the fields.
    pub const NAMES: [&'static str; 4] = [
        "Retry-After",
        "X-RateLimit-Remaining",
        "X-RateLimit-Limit",
        "X-RateLimit-Delay",
    ];

    /// From a header lookup by name (case-insensitive on the host's side).
    pub fn from_lookup(get: impl Fn(&str) -> Option<String>) -> Self {
        let [retry_after, remaining, limit, delay] = Self::NAMES.map(get);
        RateHeaders {
            retry_after,
            remaining,
            limit,
            delay,
        }
    }
}

/// One response from a host's send loop: status, body, throttling headers and whether it
/// carried a `WWW-Authenticate` challenge.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Reply {
    pub status: u16,
    pub body: Vec<u8>,
    pub rate: RateHeaders,
    /// The response carried `WWW-Authenticate`. Azure DevOps Services answers a missing or
    /// wrong token with a `302` to sign-in that carries one (`request::map_reply`).
    pub challenged: bool,
}

impl Reply {
    pub fn new(status: u16, body: Vec<u8>) -> Self {
        Reply {
            status,
            body,
            rate: RateHeaders::default(),
            challenged: false,
        }
    }

    pub fn with_rate(mut self, rate: RateHeaders) -> Self {
        self.rate = rate;
        self
    }

    pub fn with_challenge(mut self, challenged: bool) -> Self {
        self.challenged = challenged;
        self
    }
}

/// Whether a request with `method` may be sent again after a throttled answer. Every method
/// `check_allowed` admits is: `GET` and `OPTIONS` read, and the only `POST`s are queries.
pub fn retryable(method: &str) -> bool {
    matches!(method, "GET" | "OPTIONS" | "POST")
}

/// The wait `Retry-After` asks for, at `now_ms` (Unix milliseconds): delta seconds
/// (`120`, also `1.5`) or an IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`; a past date is no
/// wait). `None` when absent or not understood.
pub fn retry_after(value: Option<&str>, now_ms: u64) -> Option<Duration> {
    let value = value?.trim();
    if value.bytes().all(|b| b.is_ascii_digit() || b == b'.') {
        let secs: f64 = value.parse().ok()?;
        return (secs.is_finite() && secs >= 0.0).then(|| Duration::from_secs_f64(secs));
    }
    let at_ms = http_date(value)?.checked_mul(1000)?;
    Some(Duration::from_millis(at_ms.saturating_sub(now_ms)))
}

/// Whether `status` with `wait` (`retry_after`) is a throttled answer: `429`, or `503` with a
/// valid `Retry-After` (Azure DevOps Server under load).
pub fn is_throttled(status: u16, wait: Option<Duration>) -> bool {
    status == 429 || (status == 503 && wait.is_some())
}

/// The wait after attempt `attempt` (1 for the first send) without `Retry-After`:
/// `BASE_BACKOFF` doubled per attempt, plus jitter below `MAX_JITTER_MS`.
pub fn backoff(attempt: usize, now_ms: u64) -> Duration {
    let doubling = u32::try_from(attempt.saturating_sub(1))
        .unwrap_or(u32::MAX)
        .min(5);
    BASE_BACKOFF * 2u32.pow(doubling) + Duration::from_millis(jitter_ms(now_ms))
}

/// A spread in `0..MAX_JITTER_MS`, different for each call even at the same instant.
fn jitter_ms(now_ms: u64) -> u64 {
    static CALLS: AtomicU64 = AtomicU64::new(0);
    let call = CALLS.fetch_add(1, Ordering::Relaxed);
    // splitmix64: a fixed mix, no randomness source needed.
    let mut z = now_ms ^ call.wrapping_mul(0x9E37_79B9_7F4A_7C15);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    (z ^ (z >> 31)) % MAX_JITTER_MS
}

/// The pause after a successful response with `rate`, if any: the server's
/// `X-RateLimit-Delay` (at most `MAX_PACE`), and at least `LOW_REMAINING_PACE` when
/// `X-RateLimit-Remaining` is at or below 10% of `X-RateLimit-Limit` (or `LOW_REMAINING`
/// without a limit).
pub fn pace(rate: &RateHeaders) -> Option<Duration> {
    let number = |v: &Option<String>| {
        v.as_deref()
            .and_then(|s| s.trim().parse::<f64>().ok())
            .filter(|n| n.is_finite() && *n >= 0.0)
    };
    let delayed = number(&rate.delay)
        .filter(|d| *d > 0.0)
        .map(|d| Duration::from_secs_f64(d).min(MAX_PACE));
    let low = number(&rate.remaining).is_some_and(|left| match number(&rate.limit) {
        Some(limit) if limit > 0.0 => left <= limit / 10.0,
        _ => left <= LOW_REMAINING,
    });
    let low = low.then_some(LOW_REMAINING_PACE);
    delayed.max(low)
}

/// The error of a request the server still throttles: wait `wait`, rounded up to whole
/// seconds (at least 1).
pub fn throttled_error(wait: Duration) -> AppError {
    let secs = wait.as_secs() + u64::from(wait.subsec_nanos() > 0);
    AppError::new(
        ErrorCode::Server,
        format!(
            "The server is throttling requests; try again in {} s.",
            secs.max(1)
        ),
    )
}

/// Unix seconds of an IMF-fixdate (`Sun, 06 Nov 1994 08:49:37 GMT`), the form RFC 9110
/// requires senders to use. The obsolete forms are not read.
fn http_date(text: &str) -> Option<u64> {
    let (weekday, rest) = text.split_once(", ")?;
    if weekday.len() != 3 {
        return None;
    }
    let parts: Vec<&str> = rest.split(' ').collect();
    let [day, month, year, time, "GMT"] = parts[..] else {
        return None;
    };
    const MONTHS: [&str; 12] = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ];
    let month = MONTHS.iter().position(|m| *m == month)? as u32 + 1;
    let digits = |s: &str, n: usize| -> Option<u32> {
        (s.len() == n && s.bytes().all(|b| b.is_ascii_digit()))
            .then(|| s.parse().ok())
            .flatten()
    };
    let day = digits(day, 2)?;
    let year = digits(year, 4)?;
    let hms: Vec<&str> = time.split(':').collect();
    let [h, m, s] = hms[..] else {
        return None;
    };
    let (h, m, s) = (digits(h, 2)?, digits(m, 2)?, digits(s, 2)?);
    if !(1..=31).contains(&day) || h > 23 || m > 59 || s > 60 || year < 1970 {
        return None;
    }
    let days = days_from_civil(i64::from(year), month, day);
    let secs = days * 86_400 + i64::from(h * 3600 + m * 60 + s);
    u64::try_from(secs).ok()
}

/// Days since 1970-01-01 of a proleptic Gregorian date (H. Hinnant's `days_from_civil`).
fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = if month <= 2 { year - 1 } else { year };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = i64::from((month + 9) % 12);
    let doy = (153 * mp + 2) / 5 + i64::from(day) - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 2026-12-19 12:00:00 UTC.
    const NOW_MS: u64 = 1_797_681_600_000;

    #[test]
    fn retry_after_seconds_and_http_date() {
        let at = |v: &str| retry_after(Some(v), NOW_MS);
        assert_eq!(at("7"), Some(Duration::from_secs(7)));
        assert_eq!(at(" 0 "), Some(Duration::ZERO));
        assert_eq!(at("1.5"), Some(Duration::from_millis(1500)));
        assert_eq!(
            at("Sat, 19 Dec 2026 12:00:30 GMT"),
            Some(Duration::from_secs(30))
        );
        // Past dates: no wait.
        assert_eq!(at("Sat, 19 Dec 2026 11:00:00 GMT"), Some(Duration::ZERO));
        assert_eq!(
            http_date("Sun, 06 Nov 1994 08:49:37 GMT"),
            Some(784_111_777)
        );
        assert_eq!(http_date("Thu, 01 Jan 1970 00:00:00 GMT"), Some(0));
        assert_eq!(
            http_date("Tue, 29 Feb 2028 23:59:59 GMT"),
            Some(1_835_481_599)
        );
        for bad in [
            "",
            "-1",
            "soon",
            "Sunday, 06-Nov-94 08:49:37 GMT",
            "Sun Nov  6 08:49:37 1994",
            "Sun, 06 Nov 1994 08:49:37 UTC",
            "Sun, 6 Nov 1994 08:49:37 GMT",
            "Sun, 06 Foo 1994 08:49:37 GMT",
            "Sun, 06 Nov 1994 25:49:37 GMT",
        ] {
            assert_eq!(at(bad), None, "{bad}");
        }
        assert_eq!(retry_after(None, NOW_MS), None);
    }

    #[test]
    fn throttled_answers_backoff_and_pace() {
        let some = Some(Duration::from_secs(1));
        assert!(is_throttled(429, None));
        assert!(is_throttled(429, some));
        assert!(is_throttled(503, some));
        assert!(!is_throttled(503, None));
        for s in [200, 400, 403, 404, 408, 500, 502] {
            assert!(!is_throttled(s, some), "{s}");
        }
        for (attempt, base) in [(1, 2), (2, 4), (3, 8)] {
            let wait = backoff(attempt, NOW_MS);
            let base = Duration::from_secs(base);
            assert!(
                wait >= base && wait < base + Duration::from_secs(1),
                "{wait:?}"
            );
        }
        assert!(["GET", "OPTIONS", "POST"].into_iter().all(retryable));
        assert!(!retryable("PATCH") && !retryable("DELETE"));

        let rate =
            |remaining: Option<&str>, limit: Option<&str>, delay: Option<&str>| RateHeaders {
                remaining: remaining.map(String::from),
                limit: limit.map(String::from),
                delay: delay.map(String::from),
                ..RateHeaders::default()
            };
        assert_eq!(pace(&RateHeaders::default()), None);
        assert_eq!(pace(&rate(Some("150"), Some("200"), None)), None);
        assert_eq!(
            pace(&rate(Some("20"), Some("200"), None)),
            Some(LOW_REMAINING_PACE)
        );
        assert_eq!(pace(&rate(Some("5"), None, None)), Some(LOW_REMAINING_PACE));
        assert_eq!(
            pace(&rate(None, None, Some("0.250"))),
            Some(Duration::from_millis(250))
        );
        assert_eq!(
            pace(&rate(Some("5"), None, Some("2.5"))),
            Some(Duration::from_millis(2500))
        );
        assert_eq!(pace(&rate(None, None, Some("300"))), Some(MAX_PACE));
        assert_eq!(pace(&rate(Some("x"), None, Some("0"))), None);

        let message = |d| throttled_error(d).message;
        assert_eq!(
            message(Duration::from_millis(1500)),
            "The server is throttling requests; try again in 2 s."
        );
        assert!(message(Duration::ZERO).contains("in 1 s"));
        assert_eq!(throttled_error(Duration::ZERO).code, ErrorCode::Server);
    }
}
