use std::future::Future;
use std::sync::{Mutex, MutexGuard};
use std::task::{Poll, Waker};

use crate::domain::error::AppError;

enum Entry<T> {
    Reading(Vec<Waker>),
    Read { at: u64, value: T },
}

/// Coalesces concurrent reads of the same key and keeps the answer for `ttl` seconds.
/// Errors are not kept.
pub(crate) struct SharedReads<T: 'static> {
    ttl: u64,
    /// Drops other finished keys on completion to bound memory.
    keep_one: bool,
    entries: Mutex<Vec<(String, Entry<T>)>>,
}

/// Removes `key`'s reading entry and wakes its waiters, unless the read completed (`done`):
/// a call dropped or failed mid-read lets the next one read.
struct ReadingGuard<T: 'static> {
    reads: &'static SharedReads<T>,
    key: String,
    done: bool,
}

impl<T> Drop for ReadingGuard<T> {
    fn drop(&mut self) {
        if self.done {
            return;
        }
        let mut entries = self.reads.lock();
        if let Some(n) = entries.iter().position(|(k, _)| *k == self.key) {
            if let (_, Entry::Reading(wakers)) = entries.remove(n) {
                wakers.into_iter().for_each(Waker::wake);
            }
        }
    }
}

impl<T: Clone> SharedReads<T> {
    pub(crate) const fn new(ttl: u64, keep_one: bool) -> Self {
        SharedReads {
            ttl,
            keep_one,
            entries: Mutex::new(Vec::new()),
        }
    }

    /// `usable` receives the read's start time; when `start` is false, returns `None` instead of starting a new read.
    pub(crate) async fn get<F, Fut>(
        &'static self,
        key: String,
        now: u64,
        start: bool,
        usable: impl Fn(u64, &T) -> bool,
        read: F,
    ) -> Result<Option<T>, AppError>
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = Result<T, AppError>>,
    {
        loop {
            let reading = {
                let mut entries = self.lock();
                entries.retain(|(_, e)| match e {
                    Entry::Read { at, .. } => now >= *at && now - at < self.ttl,
                    Entry::Reading(_) => true,
                });
                let found = entries.iter().position(|(k, _)| *k == key);
                match found.map(|n| (n, &entries[n].1)) {
                    Some((_, Entry::Read { at, value })) if usable(*at, value) => {
                        return Ok(Some(value.clone()))
                    }
                    Some((_, Entry::Reading(_))) => true,
                    _ if !start => return Ok(None),
                    stale => {
                        if let Some(n) = stale.map(|(n, _)| n) {
                            entries.remove(n);
                        }
                        entries.push((key.clone(), Entry::Reading(Vec::new())));
                        false
                    }
                }
            };
            if !reading {
                break;
            }
            std::future::poll_fn(|cx| {
                let mut entries = self.lock();
                match entries.iter_mut().find(|(k, _)| *k == key) {
                    Some((_, Entry::Reading(wakers))) => {
                        wakers.push(cx.waker().clone());
                        Poll::Pending
                    }
                    _ => Poll::Ready(()),
                }
            })
            .await;
        }
        let mut guard = ReadingGuard {
            reads: self,
            key: key.clone(),
            done: false,
        };
        let value = read().await?;
        let mut entries = self.lock();
        if self.keep_one {
            entries.retain(|(k, e)| *k == key || matches!(e, Entry::Reading(_)));
        }
        if let Some((_, entry)) = entries.iter_mut().find(|(k, _)| *k == key) {
            let read = Entry::Read {
                at: now,
                value: value.clone(),
            };
            if let Entry::Reading(wakers) = std::mem::replace(entry, read) {
                wakers.into_iter().for_each(Waker::wake);
            }
        }
        guard.done = true;
        Ok(Some(value))
    }
}

impl<T> SharedReads<T> {
    /// Also drops in-progress entries so their results are not cached when they finish.
    pub(crate) fn forget(&self) {
        for (_, entry) in std::mem::take(&mut *self.lock()) {
            if let Entry::Reading(wakers) = entry {
                wakers.into_iter().for_each(Waker::wake);
            }
        }
    }

    fn lock(&self) -> MutexGuard<'_, Vec<(String, Entry<T>)>> {
        crate::lock_unpoisoned(&self.entries)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn forget_drops_a_finished_read_and_one_in_progress() {
        static READS: SharedReads<u32> = SharedReads::new(60, false);
        let kept = || READS.get("k".into(), 1, false, |_, _| true, || async { Ok(0) });
        let read = |value, forget: bool| {
            let read = move || async move {
                if forget {
                    READS.forget();
                }
                Ok(value)
            };
            READS.get("k".into(), 1, true, |_, _| true, read)
        };
        assert_eq!(read(1, false).await.unwrap(), Some(1));
        assert_eq!(kept().await.unwrap(), Some(1));
        READS.forget();
        assert_eq!(kept().await.unwrap(), None);
        assert_eq!(read(2, true).await.unwrap(), Some(2));
        assert_eq!(kept().await.unwrap(), None);
    }
}
