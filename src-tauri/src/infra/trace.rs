//! Diagnose mode: a redacted trace of every HTTP exchange the native transport makes
//! (security-sensitive: the trace must never hold a credential).
//!
//! - On when the app was started with `--diagnose`, or when `Settings::diagnose` is set. The
//!   check runs each time a transport is built, so a saved toggle applies from the next
//!   refresh or detection on.
//! - One file per session, `traces/trace-<unix seconds>-<pid>.log` in the app data directory,
//!   owner-only on Unix, created at the first traced exchange. Older trace files are deleted
//!   so that at most `KEEP` remain.
//! - Each exchange: method, path and query (never the scheme, host or user information), auth
//!   round, status, response headers, response body (JSON pretty-printed), truncated.
//! - Redaction: the values of `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`
//!   and `X-VSS-UserData` are never written; `WWW-Authenticate` and `Proxy-Authenticate` keep
//!   their scheme names only. Every written line then goes through `request::redact`, and
//!   every credential sent and every challenge received for the request is removed
//!   (`request::scrub_sent`). Redaction runs before truncation, so a cut cannot leave half a
//!   secret behind.
//! - Request headers and bodies are not written: the only request header with content is the
//!   credential.
//! - The server's host name is replaced with `<server>` in URLs (`://host`, any case, after
//!   user information or before a port too).
//! - Placeholders, numbered per session so a trace stays readable: people become
//!   `<person-N>`, work item titles `<title-N>`. People are found generically (identity
//!   objects: `displayName` with `uniqueName`, `descriptor` or `id`; strings shaped
//!   `Name <domain\user>` or `Name <mail>`) and by the profile's person fields (`DataFields`);
//!   titles by the profile's title field. An identity's id and subject descriptor get the
//!   person's placeholder too, so do descriptor keys anywhere, and subject descriptors
//!   (`win.…`, `aad.…`, `vssgp.…`) and user SIDs (`S-1-5-21-…`) found by shape in any text.
//!   A name, id or descriptor seen once is also replaced wherever it appears later in the
//!   session (identity and avatar URLs, `_links`, query strings). Work item ids, states,
//!   types, paths and field reference names stay.
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use reqwest::header::HeaderMap;
use reqwest::Url;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::secret::Secret;

use super::azure_devops::request::{redact, scrub_sent};

/// Folder of the trace files, in the app data directory.
const DIR: &str = "traces";
/// Trace files kept, the current one included.
const KEEP: usize = 5;
/// Characters of a response body written, after redaction.
const MAX_BODY_CHARS: usize = 64 * 1024;
/// Headers whose value is never written.
const HIDDEN: [&str; 5] = [
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-vss-userdata",
];
/// Challenge headers: scheme names only.
const CHALLENGES: [&str; 2] = ["www-authenticate", "proxy-authenticate"];
/// Keys of an identity object that name a person.
const IDENTITY_NAMES: [&str; 3] = ["displayName", "uniqueName", "mailAddress"];
/// Keys of an identity object that identify a person without naming them: the identity id
/// (a GUID) and the subject descriptor (`win.<base64 SID>` and the like). They get the
/// person's placeholder, and so do the URLs that embed them (`url`, `imageUrl`, `_links`).
const IDENTITY_IDS: [&str; 3] = ["id", "descriptor", "subjectDescriptor"];
/// With `displayName`, any of these makes an object an identity.
const IDENTITY_MARKS: [&str; 3] = ["uniqueName", "descriptor", "id"];
/// Shorter names are not replaced in free text (too likely to hit ordinary words).
const MIN_FREE_TEXT_NAME: usize = 3;
/// Subject descriptor types: `<type>.<base64url>` is a person or group anywhere in a trace.
const DESCRIPTOR_TYPES: [&str; 14] = [
    "aad", "aadgp", "aadsp", "bnd", "cuid", "imp", "msa", "s2s", "svc", "ungrp", "unusr", "vss",
    "vssgp", "win",
];
/// Shorter base64url parts after a descriptor type are not taken for a descriptor.
const MIN_DESCRIPTOR_TAIL: usize = 16;
/// Sub-authorities a SID needs to be replaced (`S-1-5-21-a-b-c-rid` has 7; well-known
/// SIDs such as `S-1-5-18` have fewer and name nobody).
const MIN_SID_PARTS: usize = 4;

/// Whether diagnose mode is on right now.
type Enabled = Box<dyn Fn() -> bool + Send + Sync>;

/// The session's trace file and the switch that turns it on.
pub struct Tracer {
    dir: PathBuf,
    file_name: String,
    enabled: Enabled,
    start: Instant,
    file: Mutex<Option<fs::File>>,
    placeholders: Mutex<Placeholders>,
}

/// The profile fields whose values the trace replaces with placeholders. Empty when no
/// profile is known (process detection reads no title nor person field).
#[derive(Debug, Clone, Default)]
pub struct DataFields {
    title: Option<String>,
    people: Vec<String>,
}

impl DataFields {
    /// The title field and the person fields (assignee, external owner) of `profile`.
    pub fn from_profile(profile: &Profile) -> Self {
        let f = &profile.fields;
        DataFields {
            title: Some(f.title.clone()).filter(|t| !t.is_empty()),
            people: std::iter::once(&f.assignee)
                .chain(f.external_owner.as_ref())
                .filter(|p| !p.is_empty())
                .cloned()
                .collect(),
        }
    }
}

/// Placeholders given so far in the session, by original text.
#[derive(Default)]
struct Placeholders {
    people: HashMap<String, String>,
    titles: HashMap<String, String>,
}

impl Placeholders {
    /// One placeholder for a person known by any of `names`, reused if one is known already.
    fn person(&mut self, names: &[&str]) -> String {
        let names: Vec<&str> = names.iter().copied().filter(|n| !n.is_empty()).collect();
        let found = names.iter().find_map(|n| self.people.get(*n).cloned());
        let placeholder = found.unwrap_or_else(|| {
            let known: HashSet<&String> = self.people.values().collect();
            format!("<person-{}>", known.len() + 1)
        });
        for name in names {
            self.people.insert(name.to_string(), placeholder.clone());
        }
        placeholder
    }

    fn title(&mut self, title: &str) -> String {
        let n = self.titles.len() + 1;
        self.titles
            .entry(title.to_string())
            .or_insert_with(|| format!("<title-{n}>"))
            .clone()
    }

    /// Gives a placeholder to every subject descriptor and SID in `text` that has none yet,
    /// so that `replace_known_people` replaces them too.
    fn note_identity_tokens(&mut self, text: &str) {
        let tokens = text
            .split(|c: char| !(c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_')))
            .map(|t| t.trim_end_matches('.'));
        for token in tokens {
            if !self.people.contains_key(token) && is_identity_token(token) {
                self.person(&[token]);
            }
        }
    }

    /// `text` with every known person name of at least `MIN_FREE_TEXT_NAME` characters
    /// replaced, longest first.
    fn replace_known_people(&self, text: &str) -> String {
        let mut names: Vec<(&String, &String)> = self
            .people
            .iter()
            .filter(|(n, _)| n.chars().count() >= MIN_FREE_TEXT_NAME)
            .collect();
        names.sort_by_key(|(n, _)| std::cmp::Reverse(n.len()));
        let mut out = text.to_string();
        for (name, placeholder) in names {
            if out.contains(name.as_str()) {
                out = out.replace(name.as_str(), placeholder);
            }
        }
        out
    }
}

static TRACER: OnceLock<Arc<Tracer>> = OnceLock::new();

/// Sets the session's tracer. Later calls are ignored.
pub fn install(tracer: Tracer) {
    let _ = TRACER.set(Arc::new(tracer));
}

/// The session's tracer, if one is installed and diagnose mode is on.
pub fn active() -> Option<Arc<Tracer>> {
    TRACER.get().filter(|t| (t.enabled)()).cloned()
}

/// One response, as the transport received it.
pub struct Exchange<'a> {
    pub method: &'a str,
    pub url: &'a Url,
    /// 0 for the first request, then one per answered challenge.
    pub round: usize,
    pub status: u16,
    pub headers: &'a HeaderMap,
    /// `None` when the body was not read (rejected before it).
    pub body: Option<&'a [u8]>,
    pub fields: &'a DataFields,
}

impl Tracer {
    /// `data_dir`: the app data directory. `enabled`: whether diagnose mode is on, asked
    /// each time a transport is built.
    pub fn new(data_dir: &Path, enabled: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        let started = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        Tracer {
            dir: data_dir.join(DIR),
            file_name: format!("trace-{started:012}-{}.log", std::process::id()),
            enabled: Box::new(enabled),
            start: Instant::now(),
            file: Mutex::new(None),
            placeholders: Mutex::new(Placeholders::default()),
        }
    }

    /// The session's trace file (it exists once an exchange was traced).
    pub fn path(&self) -> PathBuf {
        self.dir.join(&self.file_name)
    }

    /// Writes one exchange. `sent`: every credential sent and challenge received so far for
    /// this request.
    pub fn record(&self, exchange: &Exchange<'_>, sent: &[Secret]) {
        let text = {
            let mut ph = self.placeholders.lock().unwrap_or_else(|p| p.into_inner());
            format_exchange(self.elapsed(), exchange, sent, &mut ph)
        };
        self.write(&text);
    }

    /// Writes a request that got no usable response. `err` is already redacted.
    pub fn record_error(&self, method: &str, url: &Url, round: usize, err: &AppError) {
        let text = format!(
            "{}\nerror: {:?} {}\n",
            request_line(self.elapsed(), method, url, round),
            err.code,
            err.message
        );
        self.write(&clean(&text, &[]));
    }

    fn elapsed(&self) -> f64 {
        self.start.elapsed().as_secs_f64()
    }

    /// Appends `text`. A trace failure never fails the request: it is dropped.
    fn write(&self, text: &str) {
        let mut guard = self.file.lock().unwrap_or_else(|p| p.into_inner());
        if guard.is_none() {
            *guard = self.open().ok();
        }
        if let Some(file) = guard.as_mut() {
            let _ = file.write_all(text.as_bytes());
        }
    }

    /// Creates the session's file (owner-only on Unix), after deleting the oldest ones.
    fn open(&self) -> std::io::Result<fs::File> {
        fs::create_dir_all(&self.dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&self.dir, fs::Permissions::from_mode(0o700))?;
        }
        self.prune();
        let mut opts = fs::OpenOptions::new();
        opts.append(true).create(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts.open(self.path())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            // `mode` is masked by the umask, and does not apply to an existing file.
            file.set_permissions(fs::Permissions::from_mode(0o600))?;
        }
        writeln!(
            file,
            "# adomap {} diagnose trace. Credentials, cookies and challenge tokens are removed; work item data is not.",
            env!("CARGO_PKG_VERSION")
        )?;
        Ok(file)
    }

    /// Deletes the oldest trace files so that, with this session's, at most `KEEP` remain.
    fn prune(&self) {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return;
        };
        let mut old: Vec<PathBuf> = entries
            .filter_map(Result::ok)
            .map(|e| e.path())
            .filter(|p| {
                p.file_name()
                    .and_then(|n| n.to_str())
                    .is_some_and(|n| n.starts_with("trace-") && n.ends_with(".log"))
                    && *p != self.path()
            })
            .collect();
        // Names start with the zero-padded start time: name order is age order.
        old.sort();
        let excess = old.len().saturating_sub(KEEP - 1);
        for path in &old[..excess] {
            let _ = fs::remove_file(path);
        }
    }
}

/// `--- +1.234s GET /path?query (auth round 0)`: no scheme, host or user information.
fn request_line(elapsed: f64, method: &str, url: &Url, round: usize) -> String {
    let query = url.query().map(|q| format!("?{q}")).unwrap_or_default();
    format!(
        "\n--- +{elapsed:.3}s {method} {}{query} (auth round {round})",
        url.path()
    )
}

/// What a header value may show.
fn header_text(name: &str, value: &[u8]) -> String {
    if HIDDEN.contains(&name) {
        return "<redacted>".into();
    }
    let value = String::from_utf8_lossy(value);
    if CHALLENGES.contains(&name) {
        // `Negotiate <token>, NTLM`: the scheme of each challenge, nothing after it. Joined
        // with ` | `: `redact` would take a `,` right after `<redacted>` as part of it.
        return value
            .split(',')
            .filter_map(|c| {
                let c = c.trim();
                let scheme = c.split_whitespace().next()?;
                // A parameter of the previous challenge (`charset="UTF-8"`), not a scheme.
                if scheme.contains('=') {
                    return None;
                }
                Some(if c.len() > scheme.len() {
                    format!("{scheme} <redacted>")
                } else {
                    scheme.to_string()
                })
            })
            .collect::<Vec<_>>()
            .join(" | ");
    }
    value.into_owned()
}

/// A body as text: JSON with placeholders, pretty-printed (one value per line, so
/// line-based redaction cuts little), anything else as received.
fn body_text(body: &[u8], fields: &DataFields, ph: &mut Placeholders) -> String {
    // Some Azure DevOps error bodies start with a UTF-8 byte order mark.
    let json = body.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(body);
    serde_json::from_slice::<serde_json::Value>(json)
        .ok()
        .and_then(|mut v| {
            anonymize(&mut v, fields, ph);
            serde_json::to_string_pretty(&v).ok()
        })
        .unwrap_or_else(|| String::from_utf8_lossy(body).into_owned())
}

/// `Name <domain\user>` or `Name <name@example.test>`: the name and what is in brackets.
fn identity_string(s: &str) -> Option<(&str, &str)> {
    let inner = s.strip_suffix('>')?;
    let (name, id) = inner.rsplit_once(" <")?;
    (!name.trim().is_empty() && !id.contains(['<', '>']) && id.contains(['\\', '@']))
        .then_some((name, id))
}

/// A person in a string value: an identity string, or the whole value in a person field.
fn person_in_string(s: &str, person_field: bool, ph: &mut Placeholders) -> Option<String> {
    match identity_string(s) {
        Some((name, id)) => Some(ph.person(&[s, name, id])),
        None if person_field && !s.is_empty() => Some(ph.person(&[s])),
        None => None,
    }
}

/// Whether a JSON object is an identity (`displayName` with `uniqueName`, `descriptor` or `id`).
fn is_identity(map: &serde_json::Map<String, serde_json::Value>) -> bool {
    map.contains_key("displayName") && IDENTITY_MARKS.iter().any(|k| map.contains_key(*k))
}

/// A subject descriptor (`win.<base64url>`, `aad.…`, `vssgp.…`) or a user or domain SID
/// (`S-1-5-21-…`, `S-1-12-1-…`).
fn is_identity_token(token: &str) -> bool {
    if let Some(parts) = token.strip_prefix("S-1-") {
        let parts: Vec<&str> = parts.split('-').collect();
        return parts.len() > MIN_SID_PARTS
            && parts
                .iter()
                .all(|p| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()));
    }
    let Some((kind, tail)) = token.split_once('.') else {
        return false;
    };
    DESCRIPTOR_TYPES.contains(&kind.to_ascii_lowercase().as_str())
        && tail.len() >= MIN_DESCRIPTOR_TAIL
        && tail
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// A descriptor key (`descriptor`, `subjectDescriptor`, `identityDescriptor`): its value
/// identifies a person or group even outside an identity object.
fn is_descriptor_key(key: &str) -> bool {
    key == "descriptor" || key.ends_with("Descriptor")
}

/// The forms an identity id or descriptor may take elsewhere in a trace: as is, and a GUID
/// in lower and upper case. The all-zero GUID identifies nobody.
fn id_forms(id: &str) -> Vec<String> {
    let is_guid = id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-');
    if is_guid && id.bytes().all(|b| matches!(b, b'0' | b'-')) {
        return Vec::new();
    }
    let mut forms = vec![id.to_string()];
    if is_guid {
        forms.push(id.to_ascii_lowercase());
        forms.push(id.to_ascii_uppercase());
    }
    forms
}

/// Replaces people and titles in a JSON value, in place. Keys, ids and other values stay.
fn anonymize(value: &mut serde_json::Value, fields: &DataFields, ph: &mut Placeholders) {
    use serde_json::Value;
    match value {
        Value::Object(map) => {
            if is_identity(map) {
                let text = |k: &&str| map.get(*k).and_then(Value::as_str);
                let names: Vec<String> = IDENTITY_NAMES
                    .iter()
                    .filter_map(text)
                    .map(str::to_string)
                    .chain(IDENTITY_IDS.iter().filter_map(text).flat_map(id_forms))
                    .collect();
                let names: Vec<&str> = names.iter().map(String::as_str).collect();
                let placeholder = ph.person(&names);
                for key in IDENTITY_NAMES.iter().chain(&IDENTITY_IDS) {
                    if let Some(v @ Value::String(_)) = map.get_mut(*key) {
                        *v = Value::String(placeholder.clone());
                    }
                }
            }
            for (key, v) in map.iter_mut() {
                let Value::String(s) = v else {
                    anonymize(v, fields, ph);
                    continue;
                };
                if is_descriptor_key(key) && !s.is_empty() && !s.starts_with("<person-") {
                    *s = ph.person(&[s.as_str()]);
                } else if fields.title.as_deref() == Some(key.as_str()) {
                    *s = ph.title(s);
                } else if let Some(p) = person_in_string(s, fields.people.contains(key), ph) {
                    *s = p;
                }
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| anonymize(v, fields, ph)),
        Value::String(s) => {
            if let Some(p) = person_in_string(s, false, ph) {
                *s = p;
            }
        }
        _ => {}
    }
}

/// `text` with the host of every URL on `host` (any case, after user information or before
/// a port too) replaced with `<server>`.
fn replace_host(text: &str, host: &str) -> String {
    let host = host.to_ascii_lowercase();
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(i) = rest.find("://") {
        let (head, tail) = rest.split_at(i + 3);
        out.push_str(head);
        let end = tail
            .find(|c: char| {
                c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | '\\' | ',')
            })
            .unwrap_or(tail.len());
        let authority = &tail[..end];
        // User information ends at the last `@` (`<redacted>@host` once redacted).
        let at = authority.rfind('@').map_or(0, |a| a + 1);
        let host_port = authority[at..].to_ascii_lowercase();
        if host_port == host || host_port.starts_with(&format!("{host}:")) {
            out.push_str(&authority[..at]);
            out.push_str("<server>");
            out.push_str(&authority[at + host.len()..]);
        } else {
            out.push_str(authority);
        }
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// `text` without anything that looks like a credential, nor any value in `sent`.
fn clean(text: &str, sent: &[Secret]) -> String {
    scrub_sent(AppError::new(ErrorCode::Unexpected, redact(text)), sent).message
}

fn format_exchange(
    elapsed: f64,
    x: &Exchange<'_>,
    sent: &[Secret],
    ph: &mut Placeholders,
) -> String {
    let mut out = request_line(elapsed, x.method, x.url, x.round);
    let _ = write!(out, "\nstatus: {}\n", x.status);
    for (name, value) in x.headers {
        let _ = writeln!(
            out,
            "{name}: {}",
            header_text(name.as_str(), value.as_bytes())
        );
    }
    match x.body {
        None => out.push_str("body: not read\n"),
        Some(body) => {
            // People before the cut, so that it never leaves half a name or descriptor.
            let text = clean(&body_text(body, x.fields, ph), sent);
            ph.note_identity_tokens(&text);
            let text = ph.replace_known_people(&text);
            let total = text.chars().count();
            let _ = writeln!(out, "body: {} bytes", body.len());
            out.extend(text.chars().take(MAX_BODY_CHARS));
            if total > MAX_BODY_CHARS {
                let _ = write!(
                    out,
                    "\n[truncated: {} more characters]",
                    total - MAX_BODY_CHARS
                );
            }
            out.push('\n');
        }
    }
    // Header values and the request line too.
    // A name, identity id or descriptor seen anywhere in the session, wherever it appears
    // now; descriptors and SIDs also by their shape.
    let out = clean(&out, sent);
    ph.note_identity_tokens(&out);
    let out = ph.replace_known_people(&out);
    // The server's host name in the URLs of bodies and headers.
    match x.url.host_str() {
        Some(host) if !host.is_empty() => replace_host(&out, host),
        _ => out,
    }
}

#[cfg(test)]
mod tests {
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use reqwest::header::HeaderValue;

    use super::*;

    const TOKEN: &str = "synthetic0trace0token";

    fn headers(pairs: &[(&'static str, &str)]) -> HeaderMap {
        let mut map = HeaderMap::new();
        for (name, value) in pairs {
            map.append(*name, HeaderValue::from_str(value).unwrap());
        }
        map
    }

    fn leaks(text: &str) -> Vec<&'static str> {
        let basic = STANDARD.encode(format!(":{TOKEN}"));
        let needles: [&'static str; 6] = [
            TOKEN,
            "OnN5bnRoZXRpYzB0cmFjZTB0b2tlbg",
            "YIIsynthetic",
            "TlRMTVNTUAAC",
            "sessioncookie",
            "Synthetic User",
        ];
        assert!(basic.starts_with(needles[1]));
        needles.into_iter().filter(|n| text.contains(n)).collect()
    }

    /// Synthetic credentials everywhere a server could put them: none reaches the trace,
    /// and the useful parts (method, path, query, status, scheme names, body) do.
    #[test]
    fn exchange_is_redacted() {
        let basic = format!("Basic {}", STANDARD.encode(format!(":{TOKEN}")));
        let url = Url::parse(&format!(
            "https://user:{TOKEN}@tfs.example.test/DefaultCollection/Atlas/_apis/wit/fields?token={TOKEN}&api-version=7.1"
        ))
        .unwrap();
        let map = headers(&[
            ("content-type", "application/json"),
            ("www-authenticate", "Negotiate YIIsyntheticblob=="),
            (
                "www-authenticate",
                "NTLM TlRMTVNTUAACsynthetic, Basic realm=\"x\", NTLM",
            ),
            ("set-cookie", "sessioncookie=abc; Path=/"),
            ("x-vss-userdata", "0000:Synthetic User"),
            ("x-echo", &basic),
        ]);
        let body = format!(
            r#"{{"message":"PAT {TOKEN} rejected","raw":"{basic}","url":"https://u:{TOKEN}@h/x","self":"https://tfs.example.test/x","upper":"https://TFS.Example.TEST/y","port":"https://tfs.example.test:8443/z","creds":"https://u:{TOKEN}@TFS.example.test:8443/w","other":"https://other.example.test/v","value":[{{"name":"Atlas"}}]}}"#
        );
        let x = Exchange {
            method: "GET",
            url: &url,
            round: 1,
            status: 200,
            headers: &map,
            body: Some(body.as_bytes()),
            fields: &DataFields::default(),
        };
        let text = format_exchange(
            0.5,
            &x,
            &[Secret::new(basic.clone())],
            &mut Placeholders::default(),
        );
        assert_eq!(leaks(&text), Vec::<&str>::new(), "{text}");
        for kept in [
            "GET /DefaultCollection/Atlas/_apis/wit/fields?token=<redacted>&api-version=7.1 (auth round 1)",
            "status: 200",
            "content-type: application/json",
            "www-authenticate: Negotiate <redacted>",
            "www-authenticate: NTLM <redacted> | Basic <redacted> | NTLM\n",
            "set-cookie: <redacted>",
            "x-vss-userdata: <redacted>",
            "\"name\": \"Atlas\"",
            "\"self\": \"https://<server>/x\"",
            "\"upper\": \"https://<server>/y\"",
            "\"port\": \"https://<server>:8443/z\"",
            "\"creds\": \"https://<redacted>@<server>:8443/w\"",
            "\"other\": \"https://other.example.test/v\"",
        ] {
            assert!(text.contains(kept), "missing {kept:?} in {text}");
        }
        assert!(
            !text.to_ascii_lowercase().contains("tfs.example.test"),
            "{text}"
        );
    }

    /// A synthetic `workitemsbatch` body: no title, name, account or email survives, the same
    /// person keeps one placeholder across forms and exchanges, and the structure stays.
    #[test]
    fn titles_and_people_become_placeholders() {
        let url = Url::parse(
            "https://tfs.example.test/DefaultCollection/Atlas/_apis/wit/workitemsbatch?api-version=7.1",
        )
        .unwrap();
        // Reference names from the profile, not built in: a custom title field here.
        let fields = DataFields {
            title: Some("Custom.Heading".into()),
            people: vec!["System.AssignedTo".into(), "Custom.Owner".into()],
        };
        // Synthetic identity: the descriptor is `win.` + base64url of a made-up SID
        // (`S-1-5-21-1111111111-2222222222-3333333333-100100`).
        let first = r#"{"count":2,"value":[
            {"id":101,"rev":3,"url":"https://tfs.example.test/DefaultCollection/0f0f0f0f-0000-4000-8000-000000000101/_apis/wit/workItems/101","fields":{
                "System.WorkItemType":"User Story","System.State":"Active",
                "System.AreaPath":"Atlas\\Web","Custom.Heading":"Synthetic launch plan",
                "System.AssignedTo":{"displayName":"Riley Sample","uniqueName":"CORP\\rsample",
                    "id":"5a5a5a5a-0000-4000-8000-00000000a001",
                    "descriptor":"win.Uy0xLTUtMjEtMTExMTExMTExMS0yMjIyMjIyMjIyLTMzMzMzMzMzMzMtMTAwMTAw",
                    "url":"https://tfs.example.test/DefaultCollection/_apis/Identities/5a5a5a5a-0000-4000-8000-00000000a001",
                    "imageUrl":"https://tfs.example.test/DefaultCollection/_apis/GraphProfile/MemberAvatars/win.Uy0xLTUtMjEtMTExMTExMTExMS0yMjIyMjIyMjIyLTMzMzMzMzMzMzMtMTAwMTAw",
                    "_links":{"avatar":{"href":"https://tfs.example.test/DefaultCollection/_apis/GraphProfile/MemberAvatars/win.Uy0xLTUtMjEtMTExMTExMTExMS0yMjIyMjIyMjIyLTMzMzMzMzMzMzMtMTAwMTAw"}}},
                "System.CreatedBy":"Riley Sample <CORP\\rsample>",
                "System.ChangedBy":"Casey Doe <casey.doe@example.test>",
                "Custom.Owner":"Jordan Dummy",
                "System.History":"Jordan Dummy asked Riley Sample, see S-1-5-21-1111111111-2222222222-3333333333-100200"}},
            {"id":102,"fields":{"Custom.Heading":"Synthetic launch plan",
                "System.AssignedTo":{"displayName":"Morgan Example","id":null}}}]}"#;
        // The same person by id only (upper case), by descriptor in a query string, and a
        // group descriptor never seen in an identity object.
        let second = r#"{"value":[{"id":103,"fields":{"Custom.Heading":"Another synthetic title",
            "System.AssignedTo":{"displayName":"Riley Sample","uniqueName":"CORP\\rsample","id":"5A5A5A5A-0000-4000-8000-00000000A001"},
            "Custom.Link":"https://tfs.example.test/_apis/graph/users?subjectDescriptors=win.Uy0xLTUtMjEtMTExMTExMTExMS0yMjIyMjIyMjIyLTMzMzMzMzMzMzMtMTAwMTAw&x=1",
            "Custom.Group":"vssgp.U3ludGhldGljR3JvdXBEZXNjcmlwdG9y"}}]}"#;
        let map = HeaderMap::new();
        let mut ph = Placeholders::default();
        let mut text = String::new();
        for body in [first, second] {
            let x = Exchange {
                method: "POST",
                url: &url,
                round: 0,
                status: 200,
                headers: &map,
                body: Some(body.as_bytes()),
                fields: &fields,
            };
            text.push_str(&format_exchange(0.0, &x, &[], &mut ph));
        }
        for gone in [
            "Synthetic launch plan",
            "Another synthetic title",
            "Riley",
            "rsample",
            "Casey",
            "casey.doe",
            "Jordan",
            "Morgan",
            "Uy0xLTUtMjE",
            "S-1-5-",
            "5a5a5a5a",
            "5A5A5A5A",
            "U3ludGhldGlj",
        ] {
            assert!(!text.contains(gone), "{gone:?} in {text}");
        }
        for kept in [
            "\"id\": 101",
            "\"id\": 103",
            "\"System.WorkItemType\": \"User Story\"",
            "\"System.State\": \"Active\"",
            "\"System.AreaPath\": \"Atlas\\\\Web\"",
            "\"Custom.Heading\": \"<title-1>\"",
            "\"Custom.Heading\": \"<title-2>\"",
            // Keys in order (serde_json sorts them): `Custom.Owner` comes first.
            "\"Custom.Owner\": \"<person-1>\"",
            "\"displayName\": \"<person-2>\"",
            "\"uniqueName\": \"<person-2>\"",
            "\"System.CreatedBy\": \"<person-2>\"",
            "\"System.ChangedBy\": \"<person-3>\"",
            "\"System.History\": \"<person-1> asked <person-2>, see <person-5>\"",
            "\"displayName\": \"<person-4>\"",
            "\"descriptor\": \"<person-2>\"",
            "\"id\": \"<person-2>\"",
            "\"url\": \"https://<server>/DefaultCollection/_apis/Identities/<person-2>\"",
            "\"imageUrl\": \"https://<server>/DefaultCollection/_apis/GraphProfile/MemberAvatars/<person-2>\"",
            "\"href\": \"https://<server>/DefaultCollection/_apis/GraphProfile/MemberAvatars/<person-2>\"",
            "\"Custom.Link\": \"https://<server>/_apis/graph/users?subjectDescriptors=<person-2>&x=1\"",
            "\"Custom.Group\": \"<person-6>\"",
            // Work item ids and the project id in their URLs stay.
            "/0f0f0f0f-0000-4000-8000-000000000101/_apis/wit/workItems/101\"",
        ] {
            assert!(text.contains(kept), "missing {kept:?} in {text}");
        }
        // Item 101 and item 102 share a title: one placeholder.
        assert_eq!(text.matches("<title-1>").count(), 2, "{text}");
        assert_eq!(text.matches("<title-2>").count(), 1, "{text}");
    }

    #[test]
    fn long_body_is_truncated_after_redaction() {
        let url = Url::parse("https://h.example.test/c/_apis/x?api-version=7.1").unwrap();
        // The token sits right where a cut before redaction would split it.
        let body = format!(
            "{}{TOKEN}{}",
            "a".repeat(MAX_BODY_CHARS - 5),
            "b".repeat(10)
        );
        let map = HeaderMap::new();
        let x = Exchange {
            method: "GET",
            url: &url,
            round: 0,
            status: 500,
            headers: &map,
            body: Some(body.as_bytes()),
            fields: &DataFields::default(),
        };
        let sent = [Secret::new(format!(
            "Basic {}",
            STANDARD.encode(format!(":{TOKEN}"))
        ))];
        let text = format_exchange(0.0, &x, &sent, &mut Placeholders::default());
        assert!(!text.contains(&TOKEN[..5]), "{text}");
        assert!(text.contains("[truncated: "), "{text}");
    }

    #[test]
    fn one_private_file_per_session_and_old_ones_pruned() {
        let dir = tempfile::tempdir().unwrap();
        let traces = dir.path().join(DIR);
        fs::create_dir_all(&traces).unwrap();
        for i in 0..KEEP + 2 {
            fs::write(traces.join(format!("trace-{i:012}-1.log")), "old").unwrap();
        }
        let tracer = Tracer::new(dir.path(), || true);
        let url = Url::parse("https://h.example.test/c/_apis/x?api-version=7.1").unwrap();
        let map = HeaderMap::new();
        for round in 0..2 {
            tracer.record(
                &Exchange {
                    method: "GET",
                    url: &url,
                    round,
                    status: 401,
                    headers: &map,
                    body: Some(b""),
                    fields: &DataFields::default(),
                },
                &[],
            );
        }
        let text = fs::read_to_string(tracer.path()).unwrap();
        assert_eq!(text.matches("--- +").count(), 2, "{text}");
        let mut names: Vec<String> = fs::read_dir(&traces)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        names.sort();
        assert_eq!(names.len(), KEEP, "{names:?}");
        assert_eq!(names[0], format!("trace-{:012}-1.log", 3));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode(&traces), 0o700);
            assert_eq!(mode(&tracer.path()), 0o600);
        }
    }
}
