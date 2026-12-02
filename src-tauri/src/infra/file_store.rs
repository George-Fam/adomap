//! Settings, profile and cache in the application data directory (atomic writes).
use std::fmt;
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::domain::cache::Cache;
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::settings::Settings;
use crate::services::ports::{CacheStore, ProfileStore, SettingsStore};

/// Disk write failure.
#[derive(Debug)]
pub struct StoreError(String);

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}", self.0)
    }
}

impl std::error::Error for StoreError {}

impl From<StoreError> for AppError {
    fn from(e: StoreError) -> Self {
        AppError::new(ErrorCode::Storage, e.0)
    }
}

/// Three JSON files: `settings.json`, `profile.json` and `cache.json`.
#[derive(Clone)]
pub struct FileStore {
    dir: PathBuf,
}

/// Makes each temporary file name unique within the process.
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Writes a sibling temporary file, then renames it over `path`. The temporary name carries
/// the process id and a counter, so two writes of the same file never share it.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!("{name}.{}.{seq}.tmp", std::process::id()));
    let written = fs::File::create(&tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|_| f.sync_all()))
        .and_then(|_| fs::rename(&tmp, path));
    written.map_err(|e| {
        let _ = fs::remove_file(&tmp);
        StoreError(format!("Cannot write {name}: {e}"))
    })
}

impl FileStore {
    pub fn new(dir: PathBuf) -> Self {
        FileStore { dir }
    }

    fn write_json(&self, file: &str, bytes: Vec<u8>) -> Result<(), StoreError> {
        fs::create_dir_all(&self.dir)
            .map_err(|e| StoreError(format!("Data directory unavailable: {e}")))?;
        write_atomic(&self.dir.join(file), &bytes)
    }

    fn read_json<T: serde::de::DeserializeOwned>(&self, file: &str) -> Option<T> {
        serde_json::from_slice(&fs::read(self.dir.join(file)).ok()?).ok()
    }
}

impl SettingsStore for FileStore {
    /// `None` until settings have been saved once (first launch).
    fn load(&self) -> Option<Settings> {
        self.read_json("settings.json")
    }

    fn save(&self, settings: &Settings) -> Result<(), AppError> {
        let bytes = serde_json::to_vec_pretty(settings).map_err(|e| StoreError(e.to_string()))?;
        Ok(self.write_json("settings.json", bytes)?)
    }
}

impl ProfileStore for FileStore {
    fn load(&self) -> Option<Profile> {
        self.read_json("profile.json")
    }

    fn save(&self, profile: &Profile) -> Result<(), AppError> {
        let bytes = serde_json::to_vec_pretty(profile).map_err(|e| StoreError(e.to_string()))?;
        Ok(self.write_json("profile.json", bytes)?)
    }
}

impl CacheStore for FileStore {
    fn load(&self) -> Option<Cache> {
        self.read_json("cache.json")
    }

    fn save(&self, cache: &Cache) -> Result<(), AppError> {
        let bytes = serde_json::to_vec(cache).map_err(|e| StoreError(e.to_string()))?;
        Ok(self.write_json("cache.json", bytes)?)
    }

    fn clear(&self) {
        let _ = fs::remove_file(self.dir.join("cache.json"));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::work_item::Snapshot;

    #[test]
    fn first_launch_has_nothing_then_round_trip() {
        let d = tempfile::tempdir().unwrap();
        let store = FileStore::new(d.path().join("sub"));
        assert!(SettingsStore::load(&store).is_none() && CacheStore::load(&store).is_none());
        let s = Settings {
            server_url: "https://example.org".into(),
            project: "p".into(),
            ..Settings::default()
        };
        SettingsStore::save(&store, &s).unwrap();
        assert_eq!(SettingsStore::load(&store), Some(s));
        let c = Cache {
            server_url: "h".into(),
            collection: "c".into(),
            project: "p".into(),
            fetched_at: 42,
            data: Snapshot::default(),
        };
        CacheStore::save(&store, &c).unwrap();
        assert_eq!(CacheStore::load(&store), Some(c));
        store.clear();
        assert!(CacheStore::load(&store).is_none());
    }

    #[test]
    fn corrupt_cache_is_ignored_and_settings_never_hold_a_token() {
        let d = tempfile::tempdir().unwrap();
        let store = FileStore::new(d.path().to_path_buf());
        fs::write(d.path().join("cache.json"), b"{not json").unwrap();
        assert!(CacheStore::load(&store).is_none());
        SettingsStore::save(&store, &Settings::default()).unwrap();
        let raw = fs::read_to_string(d.path().join("settings.json"))
            .unwrap()
            .to_lowercase();
        assert!(!raw.contains("token"));
    }
}
