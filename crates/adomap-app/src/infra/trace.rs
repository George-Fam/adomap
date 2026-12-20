//! Diagnose mode: a redacted trace of every HTTP exchange the native transport makes
//! (security-sensitive: the trace must never hold a credential).
//!
//! - On when the app was started with `--diagnose`, or when `Settings::diagnose` is set. The
//!   check runs each time a transport is built, so a saved toggle applies from the next
//!   refresh or detection on.
//! - One file per session, `traces/trace-<unix seconds>-<pid>.log` in the app data directory,
//!   owner-only on Unix, created at the first traced exchange. Older trace files are deleted
//!   so that at most `KEEP` remain.
//! - Each throttling wait (`record_wait`): the request line, then the status and the wait.
//! - Each exchange: method, path and query (never the scheme, host or user information), auth
//!   round, status, response headers, response body (JSON pretty-printed), truncated.
//! - Redaction: the values of `Authorization`, `Proxy-Authorization`, `Cookie`, `Set-Cookie`
//!   and `X-VSS-UserData` are never written; challenge headers (`*-Authenticate`) keep their
//!   scheme names only. Every written text then goes through `request::redact`, and every
//!   credential sent and every challenge received for the request is removed
//!   (`request::scrub_sent`, as is and percent-encoded). `X-TFS-ServiceError` and
//!   `X-TFS-SoapException` are percent-decoded first.
//! - Request headers and bodies are not written: the only request header with content is the
//!   credential.
//! - Hosts: the authority of every absolute URL (`scheme://`, percent-encoded or JSON-escaped,
//!   scheme-relative `//host/`, `http:\\host`) and UNC path (`\\host\share`) is replaced: the
//!   server's with `<server>`, any other host with `<host-N>`. The server is the host
//!   connected to and any host a response names in a URL under the same first path segment
//!   with `/_apis/`. Those server names are also replaced as bare words.
//! - Placeholders, numbered per session so a trace stays readable: people become
//!   `<person-N>`, work item titles `<title-N>`. People are found generically (identity
//!   objects: `displayName` with `uniqueName`, `descriptor` or `id`; strings shaped
//!   `Name <domain\user>` or `Name <mail>`), by the profile's person fields (`DataFields`),
//!   and by shape in any text: `DOMAIN\user` accounts under narrow rules
//!   (`Placeholders::account_at`; never in a path field's value), e-mail addresses and UPNs,
//!   subject descriptors (`win.…`, `aad.…`, `vssgp.…`) and user SIDs (`S-1-5-21-…`). An
//!   identity's id and descriptor get the person's placeholder too.
//!   A name, id or descriptor seen once is replaced wherever it appears later in the session
//!   as a whole word (identity and avatar URLs, `_links`, query strings, free text), never in
//!   JSON keys, in a request path, or inside a dotted word such as a field reference.
//! - Everything is replaced before the body is cut, so a cut never leaves half of anything.
//!   Work item ids, states, types, paths and field reference names stay.
use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use adomap_core::azure_devops::request::{redact, scrub_sent};
use reqwest::header::HeaderMap;
use reqwest::Url;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::secret::Secret;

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
/// Challenge headers (`WWW-Authenticate`, `Proxy-Authenticate`, `LFS-Authenticate` …) end
/// with this: scheme names only.
const CHALLENGE_SUFFIX: &str = "-authenticate";
/// Azure DevOps error headers, percent-encoded: decoded for the trace, then redacted as text.
const ENCODED_ERRORS: [&str; 2] = ["x-tfs-serviceerror", "x-tfs-soapexception"];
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
/// Longest bracketed IPv6 host read in a URL.
const MAX_IPV6: usize = 64;
/// Characters of a URL path read to tell whether the URL names the server (`/_apis/`).
const MAX_ALIAS_PATH: usize = 512;
/// Longest domain of a `DOMAIN\user` account (a NetBIOS name has at most 15 characters).
const MAX_ACCOUNT_DOMAIN: usize = 15;
/// Shorter user parts are not taken for an account (`hello\n` is an escape).
const MIN_ACCOUNT_USER: usize = 2;
/// Bytes read back from an account's `\` to find a path root with spaces (`My Project\A`).
const MAX_ROOT_SCAN: usize = 256;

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

/// The profile fields whose values the trace replaces with placeholders, and those whose
/// values are paths (their first segment is a path root, not an account domain). Empty
/// when no profile is known (process detection reads no title nor person field).
#[derive(Debug, Clone, Default)]
pub struct DataFields {
    title: Option<String>,
    people: Vec<String>,
    paths: Vec<String>,
}

impl DataFields {
    /// The title field, the person fields (assignee, external owner), and the project and
    /// iteration fields of `profile`.
    pub fn from_profile(profile: &Profile) -> Self {
        let f = &profile.fields;
        let set = |fields: &[&String]| -> Vec<String> {
            fields
                .iter()
                .filter(|p| !p.is_empty())
                .map(|p| p.to_string())
                .collect()
        };
        let mut people = vec![&f.assignee];
        people.extend(f.external_owner.as_ref());
        DataFields {
            title: Some(f.title.clone()).filter(|t| !t.is_empty()),
            people: set(&people),
            paths: set(&[&f.project, &f.iteration]),
        }
    }
}

/// Placeholders given so far in the session, by original text.
#[derive(Default)]
struct Placeholders {
    people: HashMap<String, String>,
    /// Placeholders `<person-N>` given so far.
    person_count: usize,
    /// Known names of at least `MIN_FREE_TEXT_NAME` characters, by their first word:
    /// (byte offset of that word in the name, name), longest first.
    by_word: HashMap<String, Vec<(usize, String)>>,
    titles: HashMap<String, String>,
    /// The server's host names (ASCII form, lower case): the one connected to and its
    /// aliases.
    server: HashSet<String>,
    /// Other host names (ASCII form, lower case) and their placeholders.
    hosts: HashMap<String, String>,
    /// First segments of paths (lower case): `Root\Child` is a path, not an account.
    path_roots: HashSet<String>,
    /// Domains of the `DOMAIN\user` accounts of known people (lower case).
    domains: HashSet<String>,
}

/// What `Placeholders::scrub` replaces besides URL hosts and identity tokens.
#[derive(Clone, Copy)]
struct Scan {
    /// Known names, accounts and bare server names. Not in a request path.
    names: bool,
    /// Accounts and addresses by shape. Not in the value of a path field.
    accounts: bool,
    /// The text is a whole JSON string value: `DOMAIN\user` alone in it is an account.
    value: bool,
}

/// A request path: hosts and identity tokens only.
const SCAN_PATH: Scan = Scan {
    names: false,
    accounts: false,
    value: false,
};
/// Free text (headers, errors, a body that is not JSON).
const SCAN_TEXT: Scan = Scan {
    names: true,
    accounts: true,
    value: false,
};
/// A JSON string value (not of a path field).
const SCAN_VALUE: Scan = Scan {
    names: true,
    accounts: true,
    value: true,
};

impl Placeholders {
    /// One placeholder for a person known by any of `names`, reused if one is known already.
    /// A new one even when every name is empty, so no two people share a number.
    fn person(&mut self, names: &[&str]) -> String {
        let names: Vec<&str> = names.iter().copied().filter(|n| !n.is_empty()).collect();
        let placeholder = match names.iter().find_map(|n| self.people.get(*n)) {
            Some(known) => known.clone(),
            None => {
                self.person_count += 1;
                format!("<person-{}>", self.person_count)
            }
        };
        for name in names {
            if let Some((domain, _)) = name.split_once('\\') {
                if is_account_domain(domain) {
                    self.domains.insert(domain.to_ascii_lowercase());
                }
            }
            if !self.people.contains_key(name) {
                self.people.insert(name.to_string(), placeholder.clone());
                self.index(name);
            }
        }
        placeholder
    }

    /// Makes `name` findable in free text by its first word.
    fn index(&mut self, name: &str) {
        if name.chars().count() < MIN_FREE_TEXT_NAME || placeholder_len(name) == Some(name.len()) {
            return;
        }
        let Some(offset) = name.find(char::is_alphanumeric) else {
            return;
        };
        let word = &name[offset..offset + word_len(&name[offset..])];
        let names = self.by_word.entry(word.to_string()).or_default();
        names.push((offset, name.to_string()));
        names.sort_by_key(|(_, n)| std::cmp::Reverse(n.len()));
    }

    fn title(&mut self, title: &str) -> String {
        let n = self.titles.len() + 1;
        self.titles
            .entry(title.to_string())
            .or_insert_with(|| format!("<title-{n}>"))
            .clone()
    }

    /// The segments of a path or of a request URL path: never an account domain.
    fn note_path_roots(&mut self, path: &str) {
        let root = path
            .trim_start_matches('\\')
            .split('\\')
            .next()
            .unwrap_or("");
        if !root.is_empty() {
            self.path_roots.insert(root.to_lowercase());
        }
    }

    /// The host connected to, and every host that `text` (a response) names in a URL under
    /// the same first path segment, with `/_apis/`: the server under another name.
    fn note_server(&mut self, url: &Url, text: &str) {
        if let Some(host) = url.host_str().filter(|h| !h.is_empty()) {
            self.server.insert(normalize_host(host));
        }
        let first = url
            .path_segments()
            .and_then(|mut s| s.next())
            .unwrap_or("")
            .to_lowercase();
        if first.is_empty() || text.is_empty() {
            return;
        }
        for hit in url_hosts(text) {
            let Some(path) = hit.path else { continue };
            // At most `MAX_ALIAS_PATH` characters, up to the end of the URL or the start of
            // the next one (`:`), so that the whole pass stays linear in the text.
            let path: String = text[path..]
                .chars()
                .take(MAX_ALIAS_PATH)
                .take_while(|c| {
                    !c.is_whitespace()
                        && !matches!(
                            c,
                            '"' | '\''
                                | '<'
                                | '>'
                                | ','
                                | ';'
                                | '('
                                | ')'
                                | '['
                                | ':'
                                | '?'
                                | '#'
                                | '='
                        )
                })
                .filter(|c| *c != '\\')
                .collect::<String>()
                .to_lowercase();
            let same_root = path
                .strip_prefix('/')
                .and_then(|p| p.split('/').next())
                .is_some_and(|s| s == first);
            if !same_root || !path.contains("/_apis/") {
                continue;
            }
            let host = normalize_host(&text[hit.start..hit.end]);
            if !self.hosts.contains_key(&host) {
                self.server.insert(host);
            }
        }
    }

    /// The placeholder of a host: `<server>` or `<host-N>`.
    fn host(&mut self, host: &str) -> String {
        let host = normalize_host(host);
        if self.server.contains(&host) {
            return "<server>".into();
        }
        let n = self.hosts.len() + 1;
        self.hosts
            .entry(host)
            .or_insert_with(|| format!("<host-{n}>"))
            .clone()
    }

    /// `text` with the host of every URL replaced, then identity tokens and what `scan`
    /// asks for.
    fn scrub(&mut self, text: &str, scan: Scan) -> String {
        let text = self.replace_urls(text);
        self.replace_words(&text, scan)
    }

    fn replace_urls(&mut self, text: &str) -> String {
        let hits = url_hosts(text);
        if hits.is_empty() {
            return text.to_string();
        }
        let mut out = String::with_capacity(text.len());
        let mut copied = 0;
        for hit in hits {
            let host = &text[hit.start..hit.end];
            if hit.relative && !(host.contains(['.', '[']) || self.is_known_host(host)) {
                continue;
            }
            out.push_str(&text[copied..hit.start]);
            out.push_str(&self.host(host));
            copied = hit.end;
        }
        out.push_str(&text[copied..]);
        out
    }

    fn is_known_host(&self, host: &str) -> bool {
        let host = normalize_host(host);
        self.server.contains(&host) || self.hosts.contains_key(&host)
    }

    /// One pass over the words of `text`: placeholders are kept, and each word that starts
    /// a token (not inside a dotted word, an account or an address) may be replaced.
    fn replace_words(&mut self, text: &str, scan: Scan) -> String {
        let mut out = String::with_capacity(text.len());
        let mut copied = 0;
        let mut i = 0;
        while i < text.len() {
            let c = text[i..].chars().next().unwrap_or(' ');
            if c == '<' {
                if let Some(len) = placeholder_len(&text[i..]) {
                    i += len;
                    continue;
                }
            }
            if !c.is_alphanumeric() || !starts_token(text, i) {
                i += c.len_utf8();
                continue;
            }
            let end = i + token_len(&text[i..]);
            match self.word_at(text, i, end, scan) {
                Some((start, len, replacement)) if start >= copied => {
                    out.push_str(&text[copied..start]);
                    out.push_str(&replacement);
                    i = start + len;
                    copied = i;
                }
                _ => i = end,
            }
        }
        out.push_str(&text[copied..]);
        out
    }

    /// The replacement of the token `text[i..end]`, if any: (start, length, text).
    fn word_at(
        &mut self,
        text: &str,
        i: usize,
        end: usize,
        scan: Scan,
    ) -> Option<(usize, usize, String)> {
        let token = text[i..end].trim_end_matches(['.', '-', '_']);
        if is_identity_token(token) {
            return Some((i, token.len(), self.person(&[token])));
        }
        if !scan.names {
            return None;
        }
        if let Some(found) = self.known_name_at(text, i) {
            return Some(found);
        }
        if scan.accounts {
            if let Some((len, account)) = self.account_at(text, i, end, scan.value) {
                return Some((i, len, self.person(&[&account])));
            }
        }
        self.is_bare_server(text, i, token)
            .then(|| (i, token.len(), "<server>".to_string()))
    }

    /// The longest known name at `text[i..]` (or starting a few characters before, for a
    /// name such as `[Project]\Group`) that ends at a word boundary.
    fn known_name_at(&self, text: &str, i: usize) -> Option<(usize, usize, String)> {
        let word = &text[i..i + word_len(&text[i..])];
        let names = self.by_word.get(word)?;
        names.iter().find_map(|(offset, name)| {
            let start = i.checked_sub(*offset)?;
            let rest = text.get(start..)?;
            if !rest.starts_with(name.as_str()) || continues_token(&rest[name.len()..]) {
                return None;
            }
            let placeholder = self.people.get(name)?.clone();
            Some((start, name.len(), placeholder))
        })
    }

    /// An account at `text[i..]`, whose first token ends at `end`: its length and its plain
    /// form. `value`: `text` is a whole JSON string value.
    ///
    /// - `DOMAIN\user` (the `\` may be JSON-escaped), where `DOMAIN` is a NetBIOS-like name
    ///   (letters, digits, `-`, `_`, at most 15) and not a path root, `user` has at least two
    ///   characters, and no `\` comes right before or after (a path). And one of: quoted
    ///   (`'DOMAIN\user'`, `"DOMAIN\\user"` JSON-escaped, or the whole JSON value), `DOMAIN`
    ///   in upper case, or `DOMAIN` already seen in a known person's account.
    /// - An address `user@domain.tld` (e-mail or UPN).
    fn account_at(&self, text: &str, i: usize, end: usize, value: bool) -> Option<(usize, String)> {
        let first = &text[i..end];
        let rest = &text[end..];
        if let Some(after) = rest.strip_prefix('\\') {
            let (sep, user) = match after.strip_prefix('\\') {
                Some(u) => (2, u),
                None => (1, after),
            };
            // A machine account ends with `$`.
            let len = user
                .find(|c: char| !(is_token_char(c) || c == '$'))
                .unwrap_or(user.len());
            let name = user[..len].trim_end_matches(['.', '-', '_']);
            let stop = end + sep + name.len();
            let (before, after) = (&text[..i], &text[stop..]);
            if !is_account_domain(first)
                || name.chars().count() < MIN_ACCOUNT_USER
                || !name.starts_with(char::is_alphanumeric)
                || before.ends_with('\\')
                || after.starts_with('\\')
                || self.is_path_root(text, i, end)
            {
                return None;
            }
            let quoted = |q: char| before.ends_with(q) && after.starts_with(q);
            let upper = !first.bytes().any(|b| b.is_ascii_lowercase());
            let accepted = quoted('\'')
                || (sep == 2 && quoted('"'))
                || (value && i == 0 && stop == text.len())
                || (upper && first.bytes().any(|b| b.is_ascii_alphabetic()))
                || self.domains.contains(&first.to_ascii_lowercase());
            return accepted.then(|| (stop - i, format!("{first}\\{name}")));
        }
        let after = rest.strip_prefix('@')?;
        let domain = after[..token_len(after)].trim_end_matches(['.', '-', '_']);
        let tld = domain.rsplit('.').next().unwrap_or("");
        (domain.contains('.') && tld.len() >= 2 && tld.chars().all(char::is_alphabetic))
            .then(|| (end - i + 1 + domain.len(), format!("{first}@{domain}")))
    }

    /// Whether the text before the `\\` at `end` ends with a known path root: the word at
    /// `i`, or the words before it in the same segment (`My Project` in `My Project\Team`).
    fn is_path_root(&self, text: &str, i: usize, end: usize) -> bool {
        if self.path_roots.is_empty() {
            return false;
        }
        let mut floor = end.saturating_sub(MAX_ROOT_SCAN);
        while !text.is_char_boundary(floor) {
            floor += 1;
        }
        let start = text[floor..i]
            .rfind(|c: char| {
                matches!(
                    c,
                    '\\' | '"'
                        | '\''
                        | '\n'
                        | '\r'
                        | '\t'
                        | '<'
                        | '>'
                        | '('
                        | '['
                        | '{'
                        | ','
                        | ';'
                        | ':'
                        | '/'
                        | '='
                )
            })
            .map_or(floor, |p| floor + p + 1);
        let segment = text[start..end].to_lowercase();
        let token = text[i..end].to_lowercase();
        self.path_roots.contains(&token)
            || self.path_roots.contains(segment.trim_start())
            || segment
                .match_indices(' ')
                .any(|(p, _)| self.path_roots.contains(&segment[p + 1..]))
    }

    /// Whether `token` at `text[i..]` is the server's name, as a bare word. A one-label name
    /// is not taken next to a `/` (a path segment such as `/tfs/`).
    fn is_bare_server(&self, text: &str, i: usize, token: &str) -> bool {
        let host = if token.is_ascii() {
            // Most words: no server name has their length.
            if !self.server.iter().any(|s| s.len() == token.len()) {
                return false;
            }
            token.to_ascii_lowercase()
        } else if token.contains('.') {
            normalize_host(token)
        } else {
            return false;
        };
        if !self.server.contains(&host) {
            return false;
        }
        host.contains(['.', ':'])
            || !(text[..i].ends_with('/') || text[i + token.len()..].starts_with('/'))
    }
}

/// `<name>` or `<name-N>` at the start of `s` (`<server>`, `<redacted>`, `<person-3>`): its
/// length.
fn placeholder_len(s: &str) -> Option<usize> {
    let inner = s.strip_prefix('<')?;
    let letters = inner.bytes().take_while(u8::is_ascii_lowercase).count();
    if letters == 0 {
        return None;
    }
    let mut len = 1 + letters;
    if s[len..].starts_with('-') {
        let digits = s[len + 1..].bytes().take_while(u8::is_ascii_digit).count();
        if digits == 0 {
            return None;
        }
        len += 1 + digits;
    }
    s[len..].starts_with('>').then_some(len + 1)
}

/// Length of the run of alphanumeric characters at the start of `s`.
fn word_len(s: &str) -> usize {
    s.find(|c: char| !c.is_alphanumeric()).unwrap_or(s.len())
}

/// A character of a dotted word (`System.State`, a GUID, a host name, a descriptor).
fn is_token_char(c: char) -> bool {
    c.is_alphanumeric() || matches!(c, '.' | '-' | '_')
}

/// Length of the dotted word at the start of `s`.
fn token_len(s: &str) -> usize {
    s.find(|c: char| !is_token_char(c)).unwrap_or(s.len())
}

/// Whether a token starts at `text[i..]`: not inside a dotted word, nor right after the
/// `\` of an account or the `@` of an address.
fn starts_token(text: &str, i: usize) -> bool {
    let before = &text[..i];
    let Some(prev) = before.chars().next_back() else {
        return true;
    };
    if is_token_char(prev) {
        return false;
    }
    if matches!(prev, '\\' | '@') {
        let rest = before[..before.len() - 1].trim_end_matches('\\');
        return !rest.ends_with(is_token_char);
    }
    true
}

/// Whether `after` continues the word that ends right before it: an alphanumeric character,
/// or `.`, `-`, `_`, `\` or `@` followed by one (`System` in `System.State`).
fn continues_token(after: &str) -> bool {
    let mut chars = after.chars();
    match chars.next() {
        Some(c) if c.is_alphanumeric() => true,
        Some('.' | '-' | '_' | '@') => chars.next().is_some_and(char::is_alphanumeric),
        Some('\\') => chars
            .find(|c| *c != '\\')
            .is_some_and(char::is_alphanumeric),
        _ => false,
    }
}

/// A NetBIOS-like domain name: letters, digits, `-` and `_`, at most 15.
fn is_account_domain(domain: &str) -> bool {
    !domain.is_empty()
        && domain.len() <= MAX_ACCOUNT_DOMAIN
        && domain
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
}

/// A host found in a URL: its byte range, whether the URL is scheme-relative (`//host/`),
/// and where its path starts, when the path is plain text.
struct UrlHost {
    start: usize,
    end: usize,
    relative: bool,
    path: Option<usize>,
}

/// The hosts of every URL in `text`: after `://`, `:\/\/` (JSON-escaped), `%3A%2F%2F` and
/// `%253A%252F%252F` (percent-encoded once and twice), and scheme-relative `//`. And the
/// hosts of UNC paths and `http:\\` URLs (see `unc_host`).
fn url_hosts(text: &str) -> Vec<UrlHost> {
    let bytes = text.as_bytes();
    let mut hits = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let rest = &bytes[i..];
        if bytes[i] == b'\\' {
            let run = rest.iter().take_while(|b| **b == b'\\').count();
            match unc_host(text, i, run) {
                Some((start, end)) => {
                    hits.push(UrlHost {
                        start,
                        end,
                        relative: false,
                        path: None,
                    });
                    i = end;
                }
                None => i += run,
            }
            continue;
        }
        let starts_ci = |m: &[u8]| rest.len() >= m.len() && rest[..m.len()].eq_ignore_ascii_case(m);
        // (marker length, plain path, scheme-relative)
        let marker = match bytes[i] {
            b':' if rest.starts_with(b"://") => Some((3, true, false)),
            b':' if rest.starts_with(br":\/\/") => Some((5, true, false)),
            b'%' if starts_ci(b"%3a%2f%2f") => Some((9, false, false)),
            b'%' if starts_ci(b"%253a%252f%252f") => Some((15, false, false)),
            b'/' if rest.starts_with(b"//")
                && !rest[2..].starts_with(b"/")
                && (i == 0 || b" \t\r\n\"'=(<>,[".contains(&bytes[i - 1])) =>
            {
                Some((2, true, true))
            }
            _ => None,
        };
        let Some((len, plain, relative)) = marker else {
            i += 1;
            continue;
        };
        let from = i + len;
        match authority_host(&text[from..]) {
            Some((start, end)) => {
                let (start, end) = (from + start, from + end);
                let port = text[end..]
                    .strip_prefix(':')
                    .map_or(0, |p| 1 + p.bytes().take_while(u8::is_ascii_digit).count());
                let path_start = end + port;
                let path = (plain
                    && (text[path_start..].starts_with('/')
                        || text[path_start..].starts_with("\\/")))
                .then_some(path_start);
                hits.push(UrlHost {
                    start,
                    end,
                    relative,
                    path,
                });
                i = end;
            }
            None => i = from,
        }
    }
    hits
}

/// The host after the run of `run` backslashes at `text[i..]`, if it starts a UNC path
/// (`\\\\host\\share`, at the start of the text or after a blank, a quote or `=([<>,`) or
/// follows `http:` or `https:` (any case). JSON-escaped too: four backslashes, then two
/// before the share. A rooted path (`\\\\Project\\\\Area` escaped) is not a UNC path.
fn unc_host(text: &str, i: usize, run: usize) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    if run != 2 && run != 4 {
        return None;
    }
    let before = &bytes[..i];
    let ends_ci =
        |s: &[u8]| before.len() >= s.len() && before[i - s.len()..].eq_ignore_ascii_case(s);
    let web = ends_ci(b"http:") || ends_ci(b"https:");
    let unc = i == 0 || b" \t\r\n\"'=(<>,[".contains(&bytes[i - 1]);
    if !web && !unc {
        return None;
    }
    let from = i + run;
    let (start, end) = authority_host(&text[from..])?;
    let (start, end) = (from + start, from + end);
    // A UNC path goes on with its share: as many backslashes as the escaping uses, then a
    // name.
    let k = run / 2;
    let after = &bytes[end..];
    let share = after.len() > k
        && after[..k].iter().all(|b| *b == b'\\')
        && !after[k].is_ascii_whitespace()
        && !matches!(after[k], b'\\' | b'"' | b'\'');
    (web || share).then_some((start, end))
}

/// The host in the authority at the start of `s` (after any user information): its byte
/// range. A trailing `.` (end of a sentence) is not part of it.
fn authority_host(s: &str) -> Option<(usize, usize)> {
    let user = if s.starts_with("<redacted>@") {
        "<redacted>@".len()
    } else {
        let stop = s
            .find(|c: char| {
                c.is_whitespace()
                    || matches!(
                        c,
                        '/' | '?'
                            | '#'
                            | '@'
                            | '"'
                            | '\''
                            | '<'
                            | '>'
                            | '\\'
                            | '['
                            | ']'
                            | '('
                            | ')'
                            | ','
                            | ';'
                            | '%'
                    )
            })
            .unwrap_or(s.len());
        if s[stop..].starts_with('@') {
            stop + 1
        } else {
            0
        }
    };
    let host = &s[user..];
    let len = if host.starts_with('[') {
        host.find(']').filter(|e| *e < MAX_IPV6)? + 1
    } else {
        let run = host
            .find(|c: char| !(c.is_alphanumeric() || matches!(c, '-' | '.' | '_')))
            .unwrap_or(host.len());
        host[..run].trim_end_matches(['.', '-', '_']).len()
    };
    (len > 0).then_some((user, user + len))
}

/// A host name as the transport sees it: ASCII (an internationalized name in its `xn--`
/// form), lower case, without IPv6 brackets.
fn normalize_host(host: &str) -> String {
    let host = if host.is_ascii() {
        host.to_string()
    } else {
        Url::parse(&format!("http://{host}/"))
            .ok()
            .and_then(|u| u.host_str().map(str::to_string))
            .unwrap_or_else(|| host.to_string())
    };
    host.trim_start_matches('[')
        .trim_end_matches(']')
        .to_lowercase()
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
    /// `None` when the body was not read (rejected before it, or reading it failed).
    pub body: Option<&'a [u8]>,
    /// Why the response was not used, if it was not. Already redacted.
    pub error: Option<&'a AppError>,
    pub fields: &'a DataFields,
}

impl Tracer {
    /// `data_dir`: the app data directory. `enabled`: whether diagnose mode is on, asked
    /// each time a transport is built.
    pub fn new(data_dir: &Path, enabled: impl Fn() -> bool + Send + Sync + 'static) -> Self {
        let started = crate::services::unix_now();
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

    /// Writes a request that got no usable response. `sent`: as for `record`.
    pub fn record_error(
        &self,
        method: &str,
        url: &Url,
        round: usize,
        err: &AppError,
        sent: &[Secret],
    ) {
        let text = {
            let mut ph = self.placeholders.lock().unwrap_or_else(|p| p.into_inner());
            ph.note_server(url, "");
            format!(
                "{}\n{}",
                request_line(self.elapsed(), method, url, round, sent, &mut ph),
                error_line(err, sent, &mut ph)
            )
        };
        self.write(&text);
    }

    /// Writes a wait of `request::execute` after a response with `status` (already written):
    /// a throttled answer before attempt `retry`, or a pause after a delayed `2xx` (`None`).
    pub fn record_wait(
        &self,
        method: &str,
        url: &Url,
        status: u16,
        wait: Duration,
        retry: Option<usize>,
        sent: &[Secret],
    ) {
        let secs = wait.as_secs_f64();
        let note = match retry {
            Some(n) => format!("throttled: HTTP {status}, waiting {secs:.3}s before attempt {n}"),
            None => format!("paced: HTTP {status} with rate-limit headers, pausing {secs:.3}s"),
        };
        let text = {
            let mut ph = self.placeholders.lock().unwrap_or_else(|p| p.into_inner());
            ph.note_server(url, "");
            format!(
                "{}\n{note}\n",
                request_line(self.elapsed(), method, url, 0, sent, &mut ph)
            )
        };
        self.write(&text);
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

/// `--- +1.234s GET /path?query (auth round 0)`: no scheme, host or user information. The
/// path keeps everything but descriptors and SIDs (it holds field references and names the
/// app chose); the query is scrubbed like any text.
fn request_line(
    elapsed: f64,
    method: &str,
    url: &Url,
    round: usize,
    sent: &[Secret],
    ph: &mut Placeholders,
) -> String {
    let path = ph.scrub(&clean(url.path(), sent), SCAN_PATH);
    let query = url
        .query()
        .map(|q| format!("?{}", ph.scrub(&clean(q, sent), SCAN_TEXT)))
        .unwrap_or_default();
    format!("\n--- +{elapsed:.3}s {method} {path}{query} (auth round {round})")
}

/// `error: <code> <message>`, scrubbed.
fn error_line(err: &AppError, sent: &[Secret], ph: &mut Placeholders) -> String {
    let text = format!("error: {:?} {}", err.code, err.message);
    format!("{}\n", ph.scrub(&clean(&text, sent), SCAN_TEXT))
}

/// What a header value may show, before the text redaction.
fn header_text(name: &str, value: &[u8]) -> String {
    if HIDDEN.contains(&name) {
        return "<redacted>".into();
    }
    if ENCODED_ERRORS.contains(&name) {
        return percent_decode(value);
    }
    let value = String::from_utf8_lossy(value);
    if name.ends_with(CHALLENGE_SUFFIX) {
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

/// `%XX` sequences decoded; invalid UTF-8 replaced.
fn percent_decode(value: &[u8]) -> String {
    let hex = |b: u8| (b as char).to_digit(16);
    let mut out = Vec::with_capacity(value.len());
    let mut i = 0;
    while i < value.len() {
        if value[i] == b'%' {
            if let (Some(h), Some(l)) = (
                value.get(i + 1).copied().and_then(hex),
                value.get(i + 2).copied().and_then(hex),
            ) {
                out.push((h * 16 + l) as u8);
                i += 3;
                continue;
            }
        }
        out.push(value[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// A body as text, with placeholders: JSON pretty-printed with every string value and key
/// redacted on its own (a redaction never runs past the end of a value, so the JSON stays
/// valid) and every value scrubbed, anything else redacted and scrubbed as received.
fn body_text(body: &[u8], fields: &DataFields, sent: &[Secret], ph: &mut Placeholders) -> String {
    // Some Azure DevOps error bodies start with a UTF-8 byte order mark.
    let json = body.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(body);
    let parsed = serde_json::from_slice::<serde_json::Value>(json)
        .ok()
        .and_then(|mut v| {
            anonymize(&mut v, fields, ph);
            scrub_strings(&mut v, fields, sent, ph, SCAN_VALUE);
            serde_json::to_string_pretty(&v).ok()
        });
    parsed.unwrap_or_else(|| ph.scrub(&clean(&String::from_utf8_lossy(body), sent), SCAN_TEXT))
}

/// Whether the values under `key` are paths (`System.AreaPath`, `path`, the profile's
/// project and iteration fields): never scanned for accounts.
fn is_path_key(key: &str, fields: &DataFields) -> bool {
    key.to_ascii_lowercase().ends_with("path") || fields.paths.iter().any(|p| p == key)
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
    kind.len() <= 5
        && DESCRIPTOR_TYPES.contains(&kind.to_ascii_lowercase().as_str())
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

/// Replaces people and titles in a JSON value, in place, and notes the path roots of the
/// profile's path fields. Keys, ids and other values stay.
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
                if s.starts_with('\\') || is_path_key(key, fields) {
                    ph.note_path_roots(s);
                }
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
            if s.starts_with('\\') {
                ph.note_path_roots(s);
            }
            if let Some(p) = person_in_string(s, false, ph) {
                *s = p;
            }
        }
        _ => {}
    }
}

/// Every string value of a JSON value redacted and scrubbed, in place; the values of path
/// fields without accounts by shape. Keys are only redacted (a last guard against
/// credentials).
fn scrub_strings(
    value: &mut serde_json::Value,
    fields: &DataFields,
    sent: &[Secret],
    ph: &mut Placeholders,
    scan: Scan,
) {
    use serde_json::Value;
    match value {
        Value::String(s) => *s = ph.scrub(&clean(s, sent), scan),
        Value::Array(items) => items
            .iter_mut()
            .for_each(|v| scrub_strings(v, fields, sent, ph, scan)),
        Value::Object(map) => {
            let entries = std::mem::take(map);
            *map = entries
                .into_iter()
                .map(|(key, mut v)| {
                    let scan = Scan {
                        accounts: !is_path_key(&key, fields),
                        ..SCAN_VALUE
                    };
                    scrub_strings(&mut v, fields, sent, ph, scan);
                    (clean(&key, sent), v)
                })
                .collect();
        }
        _ => {}
    }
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
    // The request's path segments are never account domains (`Project\Area` paths).
    for segment in x.url.path_segments().into_iter().flatten() {
        if !segment.is_empty() {
            ph.note_path_roots(&percent_decode(segment.as_bytes()));
        }
    }
    let raw = x.body.map(String::from_utf8_lossy).unwrap_or_default();
    ph.note_server(x.url, &raw);
    // The body first: the people it names are replaced in the headers too. Everything
    // before the cut, so that it never leaves half a name, host or descriptor.
    let body = x.body.map(|b| body_text(b, x.fields, sent, ph));
    let mut out = request_line(elapsed, x.method, x.url, x.round, sent, ph);
    let _ = write!(out, "\nstatus: {}\n", x.status);
    for (name, value) in x.headers {
        let text = header_text(name.as_str(), value.as_bytes());
        let _ = writeln!(out, "{name}: {}", ph.scrub(&clean(&text, sent), SCAN_TEXT));
    }
    match (x.body, body) {
        (Some(raw), Some(text)) => {
            let total = text.chars().count();
            let _ = writeln!(out, "body: {} bytes", raw.len());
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
        _ => out.push_str("body: not read\n"),
    }
    if let Some(err) = x.error {
        out.push_str(&error_line(err, sent, ph));
    }
    out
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
        let encoded = basic.replace(' ', "%20").replace('=', "%3D");
        assert!(encoded.ends_with("%3D"), "padding expected");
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
            ("lfs-authenticate", "Basic realm=\"tfs.example.test\""),
            ("set-cookie", "sessioncookie=abc; Path=/"),
            ("x-vss-userdata", "0000:Synthetic User"),
            ("x-echo", &basic),
            // The credential echoed percent-encoded (`Basic%20…%3D%3D`, lower case hex too).
            ("x-echo-encoded", &encoded),
            ("x-echo-lower", &encoded.replace("%3D", "%3d")),
        ]);
        let body = format!(
            r#"{{"message":"PAT {TOKEN} rejected","raw":"{basic}","next":"https://tfs.example.test/x?auth={encoded}&y=1","url":"https://u:{TOKEN}@h/x","self":"https://tfs.example.test/x","upper":"https://TFS.Example.TEST/y","port":"https://tfs.example.test:8443/z","creds":"https://u:{TOKEN}@TFS.example.test:8443/w","other":"https://other.example.test/v","note":"Authorization flow for the app","value":[{{"name":"Atlas"}}]}}"#
        );
        let x = Exchange {
            method: "GET",
            url: &url,
            round: 1,
            status: 200,
            headers: &map,
            body: Some(body.as_bytes()),
            error: None,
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
            "lfs-authenticate: Basic <redacted>\n",
            "x-echo-encoded: Basic%20<redacted>\n",
            "x-echo-lower: Basic%20<redacted>\n",
            "\"next\": \"https://<server>/x?auth=Basic%20<redacted>&y=1\"",
            // The rest of the value goes, not the rest of the JSON line.
            "\"note\": \"Authorization: <redacted>\",\n",
            "set-cookie: <redacted>",
            "x-vss-userdata: <redacted>",
            "\"name\": \"Atlas\"",
            "\"self\": \"https://<server>/x\"",
            "\"upper\": \"https://<server>/y\"",
            "\"port\": \"https://<server>:8443/z\"",
            "\"creds\": \"https://<redacted>@<server>:8443/w\"",
            "\"url\": \"https://<redacted>@<host-2>/x\"",
            "\"other\": \"https://<host-1>/v\"",
        ] {
            assert!(text.contains(kept), "missing {kept:?} in {text}");
        }
        assert!(
            !text.to_ascii_lowercase().contains("tfs.example.test"),
            "{text}"
        );
        let (_, json) = text.split_once("bytes\n").unwrap();
        assert!(
            serde_json::from_str::<serde_json::Value>(json).is_ok(),
            "{json}"
        );
    }

    /// The app connects by address; the server's responses use its name, an internationalized
    /// one. Every URL host goes, in every form, and the server's names as bare words too.
    #[test]
    fn every_url_host_is_replaced() {
        let url = Url::parse(
            "https://192.0.2.10/tfs/DefaultCollection/Atlas/_apis/wit/workitems?api-version=7.1",
        )
        .unwrap();
        let idn = Url::parse("https://bücher.example.test/").unwrap();
        let idn_ascii = idn.host_str().unwrap();
        let body = r#"{"url":"https://tfs.example.test/tfs/DefaultCollection/_apis/wit/workItems/1",
            "text":"See https://192.0.2.10. Or (https://tfs.example.test), <https://tfs.example.test>, https://tfs.example.test; [https://tfs.example.test] or tfs.example.test.",
            "encoded":"https%3A%2F%2Ftfs.example.test%2Ftfs%2Fx and https%3a%2f%2fother.example.test%2Fy",
            "relative":"//tfs.example.test/tfs/x",
            "plain":"192.0.2.10 and TFS.example.test:8080 and bücher.example.test",
            "unicode":"https://bücher.example.test/tfs/a",
            "unc":"\\\\tfs.example.test\\share\\x, \\\\files\\docs$ and HTTPS:\\\\tfs.example.test\\tfs",
            "other":"https://other.example.test/x and other.example.test",
            "keys":{"System.State":"Active","path":"/tfs/DefaultCollection"}}"#;
        let map = headers(&[
            ("location", "https://tfs.example.test/tfs/x"),
            // JSON-escaped: a UNC path, and a rooted path that is not one.
            ("x-path", r"\\\\files\\docs and \\Atlas\\Area"),
        ]);
        let mut ph = Placeholders::default();
        // The internationalized name, connected to in its ASCII form.
        ph.note_server(&Url::parse(&format!("https://{idn_ascii}/")).unwrap(), "");
        let x = Exchange {
            method: "GET",
            url: &url,
            round: 0,
            status: 200,
            headers: &map,
            body: Some(body.as_bytes()),
            error: None,
            fields: &DataFields::default(),
        };
        let text = format_exchange(0.0, &x, &[], &mut ph);
        for gone in ["192.0.2", "tfs.example", "TFS.example", "bücher", idn_ascii] {
            assert!(!text.contains(gone), "{gone:?} in {text}");
        }
        for kept in [
            "\"url\": \"https://<server>/tfs/DefaultCollection/_apis/wit/workItems/1\"",
            "See https://<server>. Or (https://<server>), <https://<server>>, https://<server>; [https://<server>] or <server>.",
            "https%3A%2F%2F<server>%2Ftfs%2Fx and https%3a%2f%2f<host-1>%2Fy",
            "\"relative\": \"//<server>/tfs/x\"",
            "\"plain\": \"<server> and <server>:8080 and <server>\"",
            "\"unicode\": \"https://<server>/tfs/a\"",
            // Another host: its URLs only.
            "\"other\": \"https://<host-1>/x and other.example.test\"",
            "\"System.State\": \"Active\"",
            "\"path\": \"/tfs/DefaultCollection\"",
            "location: https://<server>/tfs/x\n",
            r#""unc": "\\\\<server>\\share\\x, \\\\<host-2>\\docs$ and HTTPS:\\\\<server>\\tfs""#,
            "x-path: \\\\\\\\<host-2>\\\\docs and \\\\Atlas\\\\Area\n",
        ] {
            assert!(text.contains(kept), "missing {kept:?} in {text}");
        }
    }

    /// Accounts and addresses by shape, in bodies and in percent-encoded error headers; known
    /// names only as whole words, never in keys, field references, paths or placeholders.
    #[test]
    fn names_by_shape_and_only_whole_words() {
        let url = Url::parse(
            "https://tfs.example.test/DefaultCollection/Atlas/_apis/wit/workitemsbatch?api-version=7.1",
        )
        .unwrap();
        let fields = DataFields {
            title: None,
            people: vec!["System.AssignedTo".into()],
            paths: vec!["System.IterationPath".into()],
        };
        let body = r#"{"value":[
            {"id":1,"fields":{"System.AssignedTo":{"displayName":"","id":null}}},
            {"id":2,"fields":{
                "System.AssignedTo":{"displayName":"System","uniqueName":"CORP\\jdoe","id":"5a5a5a5a-0000-4000-8000-00000000a002"},
                "System.State":"Active",
                "System":"a key named like someone",
                "System.AreaPath":"Atlas\\Web",
                "System.IterationPath":"Releases\\Sprint 1",
                "Custom.ReleasePath":"TEAM\\Web",
                "Custom.Account":"ops\\sam",
                "Custom.Notes":"printf(\"hello\\n\") in C:\\Program Files\\Azure DevOps Server\\x.dll, see Borealis\\Platform, corp\\lee and HKLM\\Software\\Vendor",
                "System.Description":"System.State set by System, see person-1 and Systems",
                "System.History":"TF400813: The user 'CORP\\jdoe' is not authorized. Ask 'CORP\\\\kim', kim@corp.example.test or the UPN j.doe@corp.example. Path Releases\\Sprint 2."}},
            {"id":3,"fields":{"System.AssignedTo":{"displayName":"person","uniqueName":"CORP\\other","id":"5a5a5a5a-0000-4000-8000-00000000a003"}}}]}"#;
        let service_error = "TF400813%3A%20The%20user%20%27CORP%5Cjdoe%27%20is%20not%20authorized.";
        let map = headers(&[
            ("x-tfs-serviceerror", service_error),
            (
                "x-tfs-soapexception",
                "%3Cmessage%3ECORP%5Cpat%3C%2Fmessage%3E",
            ),
        ]);
        let x = Exchange {
            method: "POST",
            url: &url,
            round: 0,
            status: 401,
            headers: &map,
            body: Some(body.as_bytes()),
            error: None,
            fields: &fields,
        };
        let text = format_exchange(0.0, &x, &[], &mut Placeholders::default());
        for gone in ["jdoe", "kim", "j.doe", "CORP", "5a5a5a5a"] {
            assert!(!text.contains(gone), "{gone:?} in {text}");
        }
        for kept in [
            // The empty identity takes a number of its own.
            "\"displayName\": \"<person-1>\"",
            "\"displayName\": \"<person-2>\"",
            "\"displayName\": \"<person-3>\"",
            "\"System\": \"a key named like someone\"",
            "\"System.State\": \"Active\"",
            "\"System.AreaPath\": \"Atlas\\\\Web\"",
            "\"System.IterationPath\": \"Releases\\\\Sprint 1\"",
            // A path field is never read for accounts; a whole value is an account.
            r#""Custom.ReleasePath": "TEAM\\Web""#,
            r#""Custom.Account": "<person-4>""#,
            // Code, a file path, another project's path: no account. A domain seen in an
            // identity: an account in any case.
            r#""Custom.Notes": "printf(\"hello\\n\") in C:\\Program Files\\Azure DevOps Server\\x.dll, see Borealis\\Platform, <person-5> and HKLM\\Software\\Vendor""#,
            "\"System.Description\": \"System.State set by <person-2>, see person-1 and Systems\"",
            "\"System.History\": \"TF400813: The user '<person-2>' is not authorized. Ask '<person-6>', <person-7> or the UPN <person-8>. Path Releases\\\\Sprint 2.\"",
            "x-tfs-serviceerror: TF400813: The user '<person-2>' is not authorized.\n",
            "x-tfs-soapexception: <message><person-9></message>\n",
        ] {
            assert!(text.contains(kept), "missing {kept:?} in {text}");
        }
        assert_eq!(text.matches("<person-1>").count(), 1, "{text}");
        // The person named `person` leaves the placeholders whole.
        assert!(!text.contains("<<"), "{text}");
    }

    /// Paths of a project whose name has a space stay whole, with the project in the request
    /// path or only in the body; an all-caps mention in text too, as a known path root.
    #[test]
    fn paths_of_a_project_with_a_space_stay() {
        let body = r#"{"value":[{"id":7,"fields":{
            "System.AreaPath":"My Project\\Team A",
            "System.IterationPath":"My Project\\Sprint 1",
            "System.History":"Moved from MY PROJECT\\OPS to My Project\\Team A by CORP\\jdoe."}},
            {"id":8,"path":"\\My Project\\Area\\Team A"}]}"#;
        let fields = DataFields {
            title: None,
            people: Vec::new(),
            paths: vec!["System.IterationPath".into()],
        };
        let map = HeaderMap::new();
        for url in [
            "https://tfs.example.test/DefaultCollection/My%20Project/_apis/wit/workitemsbatch?api-version=7.1",
            "https://tfs.example.test/DefaultCollection/_apis/wit/workitemsbatch?api-version=7.1",
        ] {
            let url = Url::parse(url).unwrap();
            let x = Exchange {
                method: "POST",
                url: &url,
                round: 0,
                status: 200,
                headers: &map,
                body: Some(body.as_bytes()),
                error: None,
                fields: &fields,
            };
            let text = format_exchange(0.0, &x, &[], &mut Placeholders::default());
            for kept in [
                r#""System.AreaPath": "My Project\\Team A""#,
                r#""System.IterationPath": "My Project\\Sprint 1""#,
                r#""System.History": "Moved from MY PROJECT\\OPS to My Project\\Team A by <person-1>.""#,
                r#""path": "\\My Project\\Area\\Team A""#,
            ] {
                assert!(text.contains(kept), "missing {kept:?} in {text}");
            }
        }
    }

    /// Bodies built to make the host pass slow (a URL scan to the end of the body for each
    /// URL) finish: every pass is linear in the body.
    #[test]
    fn pathological_bodies_finish() {
        let url =
            Url::parse("https://h.example.test/tfs/_apis/wit/fields?api-version=7.1").unwrap();
        let map = HeaderMap::new();
        let size = 1 << 20;
        let bodies = [
            "https://h.example.test/tfs/_apis/x,".repeat(size / 35),
            "a://".repeat(size / 4),
            "x://h/tfs/_apis/".repeat(size / 16),
            "\\\\h\\".repeat(size / 5),
        ];
        let started = Instant::now();
        for body in &bodies {
            let x = Exchange {
                method: "GET",
                url: &url,
                round: 0,
                status: 200,
                headers: &map,
                body: Some(body.as_bytes()),
                error: None,
                fields: &DataFields::default(),
            };
            let text = format_exchange(0.0, &x, &[], &mut Placeholders::default());
            assert!(text.contains("[truncated: "));
        }
        // A quadratic pass takes minutes on these; a linear one well under a second in a
        // release build. Debug builds are too slow to time.
        if !cfg!(debug_assertions) {
            assert!(started.elapsed().as_secs() < 30, "{:?}", started.elapsed());
        }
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
            paths: Vec::new(),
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
                error: None,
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
            error: None,
            fields: &DataFields::default(),
        };
        let sent = [Secret::new(format!(
            "Basic {}",
            STANDARD.encode(format!(":{TOKEN}"))
        ))];
        let text = format_exchange(0.0, &x, &sent, &mut Placeholders::default());
        assert!(!text.contains(&TOKEN[..5]), "{text}");
        assert!(text.contains("[truncated: "), "{text}");
        // A host where the cut would fall inside it.
        let body = format!(
            "{} https://h.example.test/x",
            "a".repeat(MAX_BODY_CHARS - 15)
        );
        let x = Exchange {
            body: Some(body.as_bytes()),
            ..x
        };
        let text = format_exchange(0.0, &x, &[], &mut Placeholders::default());
        assert!(!text.contains("https://h."), "{text}");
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
                    error: None,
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
