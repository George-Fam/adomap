// On macOS, Allow covers one keychain read, so the desktop app holds one sign-in while it runs
// to avoid repeated prompts at startup. This is a personal access token or Entra refresh token;
// Entra access tokens are held elsewhere.
use std::sync::{Mutex, MutexGuard};

use adomap_core::lock_unpoisoned;

use crate::domain::error::AppError;
use crate::domain::secret::Secret;
use crate::services::unix_now;

#[derive(Default)]
pub struct HeldSignIn {
    on: bool,
    state: Mutex<State>,
    reading: Mutex<()>,
}

#[derive(Default)]
struct State {
    // A keyring read can take minutes; the counter shows whether the sign-in was forgotten or
    // replaced during it, so the result of that read is not held.
    changes: u64,
    // Count how often the person asks again so an older refusal cannot mark the token or delete
    // the keychain entry. Marking it would cause a needless read on the next manual refresh;
    // a marked token stays in use.
    asks: u64,
    token: Option<Entry>,
    origin: Option<Origin>,
    refused: bool,
}

struct Entry {
    key: String,
    sign_in: u64,
    value: Secret,
}

// Keep the token last read from or written to the keyring, and when, to compare before saving.
// A renewed Entra token differs from this copy until saved.
struct Origin {
    saved: Secret,
    at: u64,
}

// A macOS save can ask twice: once to compare, then again when the library reads before saving.
// Save renewed Entra tokens rarely, but within the 12-hour lifetime of guest account tokens.
const SAVE_EVERY_SECS: u64 = 4 * 60 * 60;

impl State {
    fn hold(&mut self, token: Option<Entry>) {
        self.changes += 1;
        self.refused = false;
        self.origin = token.as_ref().map(|e| Origin {
            saved: e.value.clone(),
            at: unix_now(),
        });
        self.token = token;
    }

    fn holds(&self, token: &Secret) -> bool {
        self.token.as_ref().is_some_and(|held| held.value == *token)
    }
}

impl HeldSignIn {
    pub fn new(on: bool) -> Self {
        HeldSignIn {
            on,
            ..HeldSignIn::default()
        }
    }

    pub fn is_on(&self) -> bool {
        self.on
    }

    fn state(&self) -> MutexGuard<'_, State> {
        lock_unpoisoned(&self.state)
    }

    fn known(&self, key: &str, sign_in: u64) -> Option<Secret> {
        let state = self.state();
        let held = state.token.as_ref();
        held.filter(|e| e.key == key && e.sign_in == sign_in)
            .map(|e| e.value.clone())
    }

    // The copy counts only for the exact keyring entry and the sign-in marker it was read under.
    // The marker is a number in the cache folder that every login and logout changes, including
    // those of adomap-cli, and is taken before the read, so a login during the read makes it unusable.
    pub fn get(
        &self,
        key: &str,
        sign_in: impl Fn() -> u64,
        read: impl FnOnce() -> Result<Option<Secret>, AppError>,
    ) -> Result<Option<Secret>, AppError> {
        if !self.on {
            return read();
        }
        if let Some(known) = self.known(key, sign_in()) {
            return Ok(Some(known));
        }
        let _one = lock_unpoisoned(&self.reading);
        let before = sign_in();
        if let Some(known) = self.known(key, before) {
            return Ok(Some(known));
        }
        let changes = {
            let mut state = self.state();
            state.hold(None);
            state.changes
        };
        let found = read()?;
        let mut state = self.state();
        if state.changes == changes {
            state.hold(found.clone().map(|value| Entry {
                key: key.to_string(),
                sign_in: before,
                value,
            }));
        }
        Ok(found)
    }

    pub fn forget(&self) {
        self.state().hold(None);
    }

    pub fn forget_token(&self, token: &Secret) {
        let mut state = self.state();
        if state.holds(token) {
            state.hold(None);
        }
    }

    // Drop a marked token only when the person asks again, so the next request reads the keychain
    // while automatic refreshes can keep using the same copy.
    pub fn ask_again(&self) {
        let mut state = self.state();
        state.asks += 1;
        if state.refused {
            state.hold(None);
        }
    }

    pub fn asks(&self) -> u64 {
        self.state().asks
    }

    // The person just saved this token, so reading it back would ask needlessly.
    pub fn hold_saved(&self, key: &str, sign_in: u64, token: &Secret) {
        if self.on {
            self.state().hold(Some(Entry {
                key: key.to_string(),
                sign_in,
                value: token.clone(),
            }));
        }
    }

    pub fn saved_for(&self, token: &Secret) -> Option<Secret> {
        let state = self.state();
        let origin = state.origin.as_ref().filter(|_| state.holds(token));
        origin.map(|o| o.saved.clone())
    }

    // Replace only the token this renewal came from, so a newer sign-in wins.
    pub fn renewed(&self, from: &Secret, to: &Secret) {
        let mut state = self.state();
        if from != to && state.holds(from) {
            state.changes += 1;
            state.refused = false;
            if let Some(entry) = &mut state.token {
                entry.value = to.clone();
            }
        }
    }

    pub fn save_due(&self, token: &Secret) -> bool {
        let state = self.state();
        let origin = state.origin.as_ref().filter(|_| state.holds(token));
        origin.is_some_and(|o| unix_now().saturating_sub(o.at) >= SAVE_EVERY_SECS)
    }

    // Even a failed or denied save waits a full interval before retrying, so each renewal
    // does not ask the same question again.
    pub fn save_tried(&self, before: &Secret, token: &Secret, saved: bool) {
        let mut state = self.state();
        if let Some(origin) = state.origin.as_mut().filter(|o| o.saved == *before) {
            origin.at = unix_now();
            if saved {
                origin.saved = token.clone();
            }
        }
    }

    pub fn accepted(&self, token: &Secret) {
        let mut state = self.state();
        if state.holds(token) {
            state.refused = false;
        }
    }

    // Keep the token usable for automatic refreshes. Return true only for its first refusal
    // while it is still held and the person has not asked again since the request began,
    // so repeated or stale refusals cannot trigger keychain cleanup.
    pub fn refuse(&self, token: &Secret, asks: u64) -> bool {
        let mut state = self.state();
        let first = state.holds(token) && state.asks == asks && !state.refused;
        state.refused |= first;
        first
    }

    #[cfg(test)]
    pub fn age(&self, secs: u64) {
        if let Some(origin) = &mut self.state().origin {
            origin.at -= secs;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};

    use super::*;
    use crate::domain::error::ErrorCode;

    struct Saved {
        held: HeldSignIn,
        marker: AtomicU64,
        reads: AtomicUsize,
    }

    impl Saved {
        fn new(on: bool) -> Self {
            Saved {
                held: HeldSignIn::new(on),
                marker: AtomicU64::new(1),
                reads: AtomicUsize::new(0),
            }
        }

        fn get(&self, key: &str, meanwhile: impl FnOnce()) -> String {
            let sign_in = || self.marker.load(Ordering::SeqCst);
            let found = self.held.get(key, sign_in, || {
                let n = self.reads.fetch_add(1, Ordering::SeqCst);
                meanwhile();
                Ok(Some(Secret::new(format!("{key}{n}"))))
            });
            found.unwrap().unwrap().expose().to_string()
        }
    }

    #[test]
    fn it_belongs_to_one_entry_and_one_sign_in() {
        let s = Saved::new(true);
        assert_eq!(s.get("a", || ()), "a0");
        assert_eq!(s.get("a", || ()), "a0");
        assert_eq!(s.get("b", || ()), "b1");
        assert_eq!(s.get("a", || ()), "a2");
        s.marker.store(2, Ordering::SeqCst);
        assert_eq!(s.get("a", || ()), "a3");
        s.held.forget();
        assert_eq!(s.get("a", || ()), "a4");
        let off = Saved::new(false);
        assert_eq!(
            (off.get("a", || ()), off.get("a", || ())),
            ("a0".into(), "a1".into())
        );
    }

    #[test]
    fn a_change_during_the_read_makes_it_unusable() {
        let s = Saved::new(true);
        s.get("a", || s.marker.store(2, Ordering::SeqCst));
        assert_eq!(s.get("a", || ()), "a1");
        s.held.forget();
        s.get("a", || s.held.forget());
        assert_eq!(s.get("a", || ()), "a3");
        s.held.forget();
        s.get("a", || s.held.hold_saved("a", 2, &Secret::new("rotated")));
        assert_eq!(s.get("a", || ()), "rotated");
    }

    #[test]
    fn a_failed_read_is_not_held() {
        let held = HeldSignIn::new(true);
        let denied = || Err(AppError::new(ErrorCode::Keyring, "denied"));
        assert!(held.get("a", || 1, denied).is_err());
        let found = held.get("a", || 1, || Ok(Some(Secret::new("t"))));
        assert!(found.unwrap().is_some());
    }

    #[test]
    fn a_refused_token_stays_until_the_person_asks() {
        let s = Saved::new(true);
        s.get("a", || ());
        let token = Secret::new("a0");
        assert!(!s.held.refuse(&Secret::new("older"), 0));
        assert!(s.held.refuse(&token, 0));
        s.held.renewed(&token, &token);
        assert!(!s.held.refuse(&token, 0), "only the first one counts");
        assert_eq!(s.get("a", || ()), "a0");
        s.held.accepted(&token);
        s.held.ask_again();
        assert_eq!(s.get("a", || ()), "a0", "accepted since");
        assert!(!s.held.refuse(&token, 0), "asked again since that request");
        assert!(s.held.refuse(&token, 1));
        s.held.ask_again();
        assert_eq!(s.get("a", || ()), "a1");
    }
}
