//! Tokens live in the system keyring only and never touch files or logs.
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{channel, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use adomap_core::lock_unpoisoned;
use keyring::Entry;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::secret::Secret;
use crate::services::ports::SecretStore;

const SERVICE: &str = "io.github.adomap";

fn keyring_error(message: &str) -> AppError {
    AppError::new(ErrorCode::Keyring, message)
}

fn unreadable() -> AppError {
    keyring_error("The system keyring is not reachable (is it running and unlocked?).")
}

#[derive(Clone, Default)]
pub struct KeyringSecretStore;

fn entry(key: &str) -> Result<Entry, AppError> {
    Entry::new(SERVICE, key).map_err(|_| keyring_error("The system keyring is unavailable."))
}

impl SecretStore for KeyringSecretStore {
    fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
        match entry(key)?.get_password() {
            Ok(t) => Ok(Some(Secret::new(t))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(_) => Err(unreadable()),
        }
    }

    fn set(&self, key: &str, token: &str) -> Result<(), AppError> {
        entry(key)?
            .set_password(token)
            .map_err(|_| keyring_error("Could not save the token in the system keyring."))
    }

    fn delete(&self, key: &str) -> Result<(), AppError> {
        match entry(key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(_) => Err(keyring_error(
                "Could not delete the token from the system keyring.",
            )),
        }
    }
}

const RECHECK: Duration = Duration::from_millis(100);

// AskOnce wraps the keyring for the desktop app. Several commands read the token at start
// (state, team list, refresh), and each read can open a system dialog. So reads run one at a
// time, and after a failed read the rest fail at once without asking until ask_again.
pub struct AskOnce<K>(Arc<Gate<K>>);

struct Gate<K> {
    keyring: K,
    turn: Mutex<()>,
    reading: Mutex<Option<Instant>>,
    refused: AtomicBool,
}

impl<K> Clone for AskOnce<K> {
    fn clone(&self) -> Self {
        AskOnce(self.0.clone())
    }
}

impl<K> AskOnce<K> {
    pub fn new(keyring: K) -> Self {
        AskOnce(Arc::new(Gate {
            keyring,
            turn: Mutex::new(()),
            reading: Mutex::new(None),
            refused: AtomicBool::new(false),
        }))
    }

    pub fn refused(&self) -> bool {
        self.0.refused.load(Ordering::SeqCst)
    }

    pub fn ask_again(&self) {
        self.0.refused.store(false, Ordering::SeqCst);
    }

    // Runs work and calls waiting once if one keyring read has itself been going on for slow.
    // Slow work without a slow keyring read is not reported, so the page never blames the keyring wrongly.
    pub fn watch<T>(
        &self,
        slow: Duration,
        waiting: impl FnOnce() + Send,
        work: impl FnOnce() -> T,
    ) -> T {
        let (done, ended) = channel::<()>();
        let reading = &self.0.reading;
        std::thread::scope(|s| {
            s.spawn(move || {
                let mut wait = slow;
                while ended.recv_timeout(wait) == Err(RecvTimeoutError::Timeout) {
                    let started = *lock_unpoisoned(reading);
                    wait = started.map_or(RECHECK, |at| slow.saturating_sub(at.elapsed()));
                    if wait.is_zero() {
                        return waiting();
                    }
                }
            });
            let out = work();
            drop(done);
            out
        })
    }
}

impl<K: SecretStore> SecretStore for AskOnce<K> {
    fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
        let gate = &self.0;
        let _turn = lock_unpoisoned(&gate.turn);
        if self.refused() {
            return Err(unreadable());
        }
        *lock_unpoisoned(&gate.reading) = Some(Instant::now());
        let found = gate.keyring.get(key);
        *lock_unpoisoned(&gate.reading) = None;
        if found.is_err() {
            gate.refused.store(true, Ordering::SeqCst);
        }
        found
    }

    // On macOS, the library reads the old entry before replacing it, so saves take a turn too:
    // they can open a dialog. After a save or deletion, an earlier failed read no longer
    // describes the entry, so reads are allowed again.
    fn set(&self, key: &str, token: &str) -> Result<(), AppError> {
        let _turn = lock_unpoisoned(&self.0.turn);
        self.0.keyring.set(key, token)?;
        self.ask_again();
        Ok(())
    }

    fn delete(&self, key: &str) -> Result<(), AppError> {
        self.0.keyring.delete(key)?;
        self.ask_again();
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::AtomicUsize;
    use std::thread::sleep;

    use super::*;

    const SLOW: Duration = Duration::from_millis(40);

    #[derive(Default)]
    struct FakeKeyring {
        takes: Duration,
        denies: AtomicBool,
        asked: AtomicUsize,
    }

    impl SecretStore for FakeKeyring {
        fn get(&self, _: &str) -> Result<Option<Secret>, AppError> {
            self.asked.fetch_add(1, Ordering::SeqCst);
            sleep(self.takes);
            if self.denies.load(Ordering::SeqCst) {
                return Err(unreadable());
            }
            Ok(Some(Secret::new("t")))
        }
        fn set(&self, _: &str, _: &str) -> Result<(), AppError> {
            Ok(())
        }
        fn delete(&self, _: &str) -> Result<(), AppError> {
            Ok(())
        }
    }

    fn keyring(takes: Duration, denies: bool) -> AskOnce<FakeKeyring> {
        AskOnce::new(FakeKeyring {
            takes,
            denies: denies.into(),
            ..FakeKeyring::default()
        })
    }

    fn read(k: &AskOnce<FakeKeyring>, work: impl FnOnce()) -> (bool, bool) {
        let waited = AtomicBool::new(false);
        let found = k.watch(
            SLOW,
            || waited.store(true, Ordering::SeqCst),
            || {
                work();
                k.get("a").is_ok_and(|t| t.is_some())
            },
        );
        (found, waited.into_inner())
    }

    #[test]
    fn only_a_slow_keyring_read_is_announced() {
        assert_eq!(read(&keyring(SLOW * 10, false), || ()), (true, true));
        let fast = keyring(Duration::ZERO, false);
        assert_eq!(read(&fast, || ()), (true, false));
        assert_eq!(read(&fast, || sleep(SLOW * 4)), (true, false));
    }

    #[test]
    fn a_short_read_in_progress_at_a_check_is_not_announced() {
        let k = keyring(Duration::ZERO, false);
        // A start in the future is a read that has only just begun at every check.
        let just_begun = Instant::now() + Duration::from_secs(3600);
        let work = || {
            *lock_unpoisoned(&k.0.reading) = Some(just_begun);
            sleep(SLOW * 4);
        };
        assert_eq!(read(&k, work), (true, false));
    }

    #[test]
    fn many_short_reads_in_a_row_are_not_announced() {
        let k = keyring(Duration::from_millis(1), false);
        let slow = Duration::from_secs(1);
        let waited = AtomicBool::new(false);
        let work = || {
            let start = Instant::now();
            while start.elapsed() < slow + RECHECK * 3 {
                assert!(k.get("a").is_ok());
            }
        };
        k.watch(slow, || waited.store(true, Ordering::SeqCst), work);
        assert!(!waited.into_inner());
    }

    #[test]
    fn a_slow_read_that_starts_late_is_announced() {
        let k = keyring(Duration::ZERO, false);
        let (announce, announced) = channel();
        let work = || {
            sleep(SLOW * 4);
            let start = Instant::now();
            *lock_unpoisoned(&k.0.reading) = Some(start);
            // The read lasts until it is announced, however slow the machine is.
            announced.recv_timeout(Duration::from_secs(30)).unwrap();
            assert!(start.elapsed() >= SLOW);
        };
        k.watch(SLOW, move || announce.send(()).unwrap(), work);
    }

    #[test]
    fn a_denied_read_is_not_repeated_until_the_user_asks() {
        let k = keyring(Duration::ZERO, true);
        let asked = || k.0.keyring.asked.load(Ordering::SeqCst);
        assert_eq!(k.get("a").unwrap_err().code, ErrorCode::Keyring);
        assert_eq!(k.get("b").unwrap_err().code, ErrorCode::Keyring);
        assert_eq!((k.refused(), asked()), (true, 1));
        k.0.keyring.denies.store(false, Ordering::SeqCst);
        k.ask_again();
        assert!(k.get("a").unwrap().is_some());
        assert_eq!((k.refused(), asked()), (false, 2));
    }

    #[test]
    fn reads_that_wait_behind_a_denied_one_do_not_ask() {
        let k = keyring(SLOW, true);
        std::thread::scope(|s| {
            for _ in 0..3 {
                s.spawn(|| assert!(k.get("a").is_err()));
            }
        });
        assert_eq!(k.0.keyring.asked.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_newly_saved_token_can_be_read_after_a_denied_read() {
        let k = keyring(Duration::ZERO, true);
        assert!(k.get("a").is_err());
        k.set("a", "t").unwrap();
        assert!(!k.refused());
    }
}
