use std::fmt;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::domain::cache::{Cache, SIGN_IN_ID};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::mark::Marks;
use crate::domain::migrate;
use crate::domain::profile::{new_profile_id, Profile};
use crate::domain::settings::{is_valid_id, Connection, Settings};
use crate::services::ports::{CacheStore, ProfileStore, SettingsStore};

const SETTINGS: &str = "settings.json";
// Host-only record for `legacy_keyring_account` (kept out of `settings.json`; older builds stored it there).
const LEGACY_KEY: &str = "legacy-keyring.json";
const LEGACY_FIELD: &str = "legacy_keyring_account";

// Scoped to `server_url` + `collection` so a stale record from a failed write never sends one server's token to another.
#[derive(serde::Serialize, serde::Deserialize)]
struct LegacyRecord {
    legacy_keyring_account: String,
    server_url: String,
    collection: String,
}

impl LegacyRecord {
    fn new(account: &str, connection: &Connection) -> Self {
        LegacyRecord {
            legacy_keyring_account: account.to_string(),
            server_url: connection.server_url.clone(),
            collection: connection.collection.clone(),
        }
    }

    fn is_for(&self, connection: &Connection) -> bool {
        let own = Connection {
            server_url: self.server_url.clone(),
            collection: self.collection.clone(),
            ..Connection::default()
        };
        own.token_key() == connection.token_key()
    }
}

const PROFILES: &str = "profiles";
const CACHES: &str = "cache";
const PROFILE_V1: &str = "profile.json";
const CACHE_V1: &str = "cache.json";
const BACKUP_V1: &str = "backup-0.3";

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

#[derive(Clone)]
pub struct FileStore {
    dir: PathBuf,
}

fn create_private(path: &Path) -> std::io::Result<fs::File> {
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // `mode` is masked by the umask, so set the exact bits on the open file.
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

// PID + counter in the temp name prevents concurrent writes to the same file from colliding.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), StoreError> {
    let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("file");
    let seq = TMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let tmp = path.with_file_name(format!("{name}.{}.{seq}.tmp", std::process::id()));
    let written = create_private(&tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|_| f.sync_all()))
        .and_then(|_| fs::rename(&tmp, path));
    written.map_err(|e| {
        let _ = fs::remove_file(&tmp);
        StoreError(format!("Cannot write {name}: {e}"))
    })
}

fn id_file(sub: &str, id: &str) -> Option<String> {
    is_valid_id(id).then(|| format!("{sub}/{id}.json"))
}

// Named like a cache file, so `delete_caches` removes it with them on a sign-in change. adomap-cli 0.8.0 and older
// have no `delete_caches`: a `login` with them changes the keyring only, and the caches and this file stay.
// No project has such an id: they are GUIDs or `local-` and a hash.
fn marks_id(project_id: &str) -> String {
    format!("{project_id}-mark")
}

// Extracts the project id from a cache file (`id_file`) or its temp file (`write_atomic`).
fn cache_id(name: &str) -> Option<&str> {
    let (id, rest) = name.split_once(".json")?;
    let number = |n: &str| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit());
    let temporary = || {
        let (pid, seq) = rest
            .strip_prefix('.')?
            .strip_suffix(".tmp")?
            .split_once('.')?;
        Some(number(pid) && number(seq))
    };
    (is_valid_id(id) && (rest.is_empty() || temporary() == Some(true))).then_some(id)
}

// The previous version is stored in the same file, so one write updates both. Version 0.8.0 ignores it
// when it reads, and drops it when it saves.
#[derive(serde::Serialize)]
struct StoredProfile<'a> {
    #[serde(flatten)]
    profile: &'a Profile,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous: Option<&'a Profile>,
}

#[derive(serde::Deserialize)]
struct PreviousVersion {
    previous: Option<Profile>,
}

impl FileStore {
    pub fn new(dir: PathBuf) -> Self {
        FileStore { dir }
    }

    // Also removes crash-leftover cache temp files, while skipping unrelated entries and the sign-in
    // marker (including its temp files, which another process may be writing); deletes all before failing.
    fn delete_caches(&self) -> std::io::Result<()> {
        let mut result = Ok(());
        for entry in fs::read_dir(self.dir.join(CACHES))? {
            let entry = entry?;
            let name = entry.file_name();
            let id = name.to_str().and_then(cache_id);
            if id.is_none_or(|id| id == SIGN_IN_ID) || entry.file_type()?.is_dir() {
                continue;
            }
            match fs::remove_file(entry.path()) {
                Err(e) if e.kind() != ErrorKind::NotFound => result = Err(e),
                _ => {}
            }
        }
        result
    }

    fn sign_in(&self) -> Option<u64> {
        let marker: Option<Cache> = self.read_json(&id_file(CACHES, SIGN_IN_ID)?);
        Some(marker.map_or(0, |m| m.sign_in))
    }

    fn write_json(&self, file: &str, bytes: &[u8]) -> Result<(), StoreError> {
        let path = self.dir.join(file);
        let parent = path.parent().unwrap_or(&self.dir);
        ensure_private_dir(&self.dir)
            .and_then(|_| ensure_private_dir(parent))
            .map_err(|e| StoreError(format!("Data directory unavailable: {e}")))?;
        write_atomic(&path, bytes)
    }

    fn read_json<T: serde::de::DeserializeOwned>(&self, file: &str) -> Option<T> {
        serde_json::from_slice(&fs::read(self.dir.join(file)).ok()?).ok()
    }

    fn write_profile(&self, profile: &Profile, previous: Option<&Profile>) -> Result<(), AppError> {
        let file = id_file(PROFILES, &profile.id)
            .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "Invalid process profile id."))?;
        let stored = StoredProfile { profile, previous };
        let bytes = serde_json::to_vec_pretty(&stored).map_err(|e| StoreError(e.to_string()))?;
        Ok(self.write_json(&file, &bytes)?)
    }

    fn settings_v1(&self) -> Option<Vec<u8>> {
        fs::read(self.dir.join(SETTINGS))
            .ok()
            .filter(|bytes| migrate::is_settings_v1(bytes))
    }

    // Never overwrites a backup; reuses the newest backup if identical so repeated failed
    // migrations do not accumulate copies.
    fn backup_v1(&self) -> Result<PathBuf, StoreError> {
        let failed = |e: std::io::Error| StoreError(format!("Cannot back up the old files: {e}"));
        ensure_private_dir(&self.dir).map_err(failed)?;
        let read = |path: PathBuf| match fs::read(path) {
            Ok(bytes) => Ok(Some(bytes)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(failed(e)),
        };
        let mut current = Vec::new();
        for name in [SETTINGS, PROFILE_V1, CACHE_V1] {
            current.push((name, read(self.dir.join(name))?));
        }
        let newest = self.newest_backup_v1();
        if let Some((_, newest)) = &newest {
            let mut same = true;
            for (name, bytes) in &current {
                // An unreadable backup file counts as different.
                same &= read(newest.join(name)).ok().as_ref() == Some(bytes);
            }
            if same {
                return Ok(newest.clone());
            }
        }
        // After the newest, not in a gap a deleted backup left: the next launch compares with
        // the newest, so a backup in a gap would be made again.
        let mut n = newest.map_or(1, |(n, _)| n + 1);
        let folder = loop {
            let folder = match n {
                1 => self.dir.join(BACKUP_V1),
                n => self.dir.join(format!("{BACKUP_V1}-{n}")),
            };
            match fs::create_dir(&folder) {
                Ok(()) => break folder,
                Err(e) if e.kind() == ErrorKind::AlreadyExists => n += 1,
                Err(e) => return Err(failed(e)),
            }
        };
        ensure_private_dir(&folder).map_err(failed)?;
        for (name, bytes) in &current {
            if let Some(bytes) = bytes {
                write_atomic(&folder.join(name), bytes)?;
            }
        }
        Ok(folder)
    }

    fn newest_backup_v1(&self) -> Option<(u64, PathBuf)> {
        let suffixed = format!("{BACKUP_V1}-");
        fs::read_dir(&self.dir)
            .ok()?
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                let n = match name.strip_prefix(&suffixed) {
                    Some(n) => n.parse::<u64>().ok()?,
                    None if name == BACKUP_V1 => 1,
                    None => return None,
                };
                e.file_type().ok()?.is_dir().then_some((n, e.path()))
            })
            .max_by_key(|(n, _)| *n)
    }

    // Write order preserves the legacy account on partial failure: write record before settings
    // when setting, remove record after settings when clearing.
    fn write_settings(&self, settings: &Settings) -> Result<(), AppError> {
        let bytes = serde_json::to_vec_pretty(settings).map_err(|e| StoreError(e.to_string()))?;
        let Some(account) = &settings.legacy_keyring_account else {
            self.write_json(SETTINGS, &bytes)?;
            // If this fails, the record stays for the same connection only, and names a 0.3
            // entry already moved or deleted: harmless, so the saved settings stand.
            let _ = fs::remove_file(self.dir.join(LEGACY_KEY));
            return Ok(());
        };
        let record = LegacyRecord::new(account, &settings.connection);
        let record = serde_json::to_vec_pretty(&record).map_err(|e| StoreError(e.to_string()))?;
        self.write_json(LEGACY_KEY, &record)?;
        Ok(self.write_json(SETTINGS, &bytes)?)
    }

    fn legacy_record(&self, connection: &Connection) -> Option<String> {
        let record: LegacyRecord = self.read_json(LEGACY_KEY)?;
        record
            .is_for(connection)
            .then_some(record.legacy_keyring_account)
    }

    // A string in `settings.json` wins (an older build may have run last); `null` counts as
    // missing and falls back to the record.
    fn read_settings(&self) -> Option<(Settings, bool)> {
        let raw: serde_json::Value =
            serde_json::from_slice(&fs::read(self.dir.join(SETTINGS)).ok()?).ok()?;
        let in_settings = raw
            .get(LEGACY_FIELD)
            .map(|v| v.as_str().filter(|a| !a.is_empty()).map(str::to_string));
        let held = in_settings.is_some();
        let mut settings: Settings = serde_json::from_value(raw).ok()?;
        settings.legacy_keyring_account = in_settings
            .flatten()
            .or_else(|| self.legacy_record(&settings.connection));
        Some((settings, held))
    }

    /// Call at launch before reading or writing settings; writes `settings.json` last so an interrupted migration retries on the next launch.
    pub fn migrate(&self) -> Result<Option<Vec<String>>, AppError> {
        let Some(old_settings) = self.settings_v1() else {
            if let Some((settings, true)) = self.read_settings() {
                let _ = self.write_settings(&settings);
            }
            return Ok(None);
        };
        self.backup_v1()?;
        let old_profile = fs::read(self.dir.join(PROFILE_V1)).ok();
        let migrated = migrate::from_v1(&old_settings, old_profile.as_deref())?;

        if let Some(profile) = &migrated.profile {
            ProfileStore::save(self, profile)?;
        }
        let old_cache = fs::read(self.dir.join(CACHE_V1));
        if let (Some(project), Ok(bytes)) = (migrated.settings.active(), old_cache) {
            if let Some(file) = id_file(CACHES, &project.id) {
                self.write_json(&file, &bytes)?;
            }
        }
        self.write_settings(&migrated.settings)?;
        let _ = fs::remove_file(self.dir.join(PROFILE_V1));
        let _ = fs::remove_file(self.dir.join(CACHE_V1));
        Ok(Some(migrated.notes))
    }

    pub fn migrated_from_v1(&self) -> Vec<(String, String)> {
        let Ok(entries) = fs::read_dir(&self.dir) else {
            return Vec::new();
        };
        let suffixed = format!("{BACKUP_V1}-");
        let mut found: Vec<(String, String)> = entries
            .flatten()
            .filter(|e| {
                e.file_name()
                    .to_str()
                    .is_some_and(|n| n == BACKUP_V1 || n.starts_with(&suffixed))
            })
            .filter_map(|e| {
                let folder = e.path();
                let read = |name: &str| -> Option<serde_json::Value> {
                    serde_json::from_slice(&fs::read(folder.join(name)).ok()?).ok()
                };
                let project = read(SETTINGS)?.get("project")?.as_str()?.trim().to_string();
                let (profile, _) = migrate::profile_from_v1(&read(PROFILE_V1)?).ok()?;
                (!project.is_empty()).then(|| (project, new_profile_id(&profile.name, &[])))
            })
            .collect();
        found.sort();
        found.dedup();
        found
    }
}

impl SettingsStore for FileStore {
    fn load(&self) -> Option<Settings> {
        self.read_settings().map(|(settings, _)| settings)
    }

    // Never replace a 0.3 `settings.json` (from a failed migration) without backing it up first.
    fn save(&self, settings: &Settings) -> Result<(), AppError> {
        if self.settings_v1().is_some() {
            self.backup_v1()?;
        }
        self.write_settings(settings)
    }
}

impl ProfileStore for FileStore {
    fn list(&self) -> Vec<Profile> {
        let Ok(entries) = fs::read_dir(self.dir.join(PROFILES)) else {
            return Vec::new();
        };
        let mut ids: Vec<String> = entries
            .flatten()
            .filter_map(|e| {
                let name = e.file_name().into_string().ok()?;
                Some(name.strip_suffix(".json")?.to_string())
            })
            .collect();
        ids.sort();
        ids.iter()
            .filter_map(|id| ProfileStore::load(self, id))
            .collect()
    }

    fn load(&self, id: &str) -> Option<Profile> {
        let mut profile: Profile = self.read_json(&id_file(PROFILES, id)?)?;
        // The file name is the id.
        profile.id = id.to_string();
        Some(profile)
    }

    fn save(&self, profile: &Profile) -> Result<(), AppError> {
        self.write_profile(profile, self.load_previous(&profile.id).as_ref())
    }

    fn replace(&self, profile: &Profile, previous: &Profile) -> Result<(), AppError> {
        self.write_profile(profile, Some(previous))
    }

    fn load_previous(&self, id: &str) -> Option<Profile> {
        let file: PreviousVersion = self.read_json(&id_file(PROFILES, id)?)?;
        file.previous
    }

    fn delete(&self, id: &str) -> Result<(), AppError> {
        let file = id_file(PROFILES, id)
            .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "Invalid process profile id."))?;
        match fs::remove_file(self.dir.join(file)) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => {
                Err(StoreError(format!("Cannot delete the process profile: {e}")).into())
            }
            _ => Ok(()),
        }
    }
}

impl CacheStore for FileStore {
    fn load(&self, project_id: &str) -> Option<Cache> {
        let cache: Cache = self.read_json(&id_file(CACHES, project_id)?)?;
        (cache.sign_in == self.sign_in()?).then_some(cache)
    }

    fn save(&self, project_id: &str, cache: &Cache) -> Result<(), AppError> {
        let file = id_file(CACHES, project_id)
            .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "Invalid project id."))?;
        let bytes = serde_json::to_vec(cache).map_err(|e| StoreError(e.to_string()))?;
        self.write_json(&file, &bytes)?;
        if project_id == SIGN_IN_ID {
            self.delete_caches()
                .map_err(|e| StoreError(format!("Data directory unavailable: {e}")))?;
        }
        Ok(())
    }

    fn clear(&self, project_id: &str) {
        if let Some(file) = id_file(CACHES, project_id) {
            let _ = fs::remove_file(self.dir.join(file));
        }
    }

    fn load_marks(&self, project_id: &str) -> Option<Marks> {
        let marks: Marks = self.read_json(&id_file(CACHES, &marks_id(project_id))?)?;
        (marks.sign_in == self.sign_in()?).then_some(marks)
    }

    fn save_marks(&self, project_id: &str, marks: &mut Marks) -> Result<(), AppError> {
        let file = id_file(CACHES, &marks_id(project_id))
            .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "Invalid project id."))?;
        Ok(self.write_json(&file, &marks.to_json()?)?)
    }

    fn clear_marks(&self, project_id: &str) {
        CacheStore::clear(self, &marks_id(project_id));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::settings::Connection;
    use crate::domain::work_item::Snapshot;

    fn settings() -> Settings {
        Settings {
            connection: Connection {
                server_url: "https://example.org".into(),
                ..Connection::default()
            },
            ..Settings::default()
        }
    }

    #[test]
    fn first_launch_has_nothing_then_round_trip() {
        let d = tempfile::tempdir().unwrap();
        let store = FileStore::new(d.path().join("sub"));
        assert!(SettingsStore::load(&store).is_none() && CacheStore::load(&store, "p").is_none());
        assert!(store.migrate().unwrap().is_none());
        SettingsStore::save(&store, &settings()).unwrap();
        assert_eq!(SettingsStore::load(&store), Some(settings()));
        let c = Cache {
            server_url: "h".into(),
            collection: "c".into(),
            project: "p".into(),
            team: String::new(),
            lane_teams: Vec::new(),
            sign_in: 0,
            fetched_at: 42,
            data: Snapshot::default(),
            history: Default::default(),
        };
        CacheStore::save(&store, "p", &c).unwrap();
        assert_eq!(CacheStore::load(&store, "p"), Some(c.clone()));
        store.clear("p");
        assert!(CacheStore::load(&store, "p").is_none());
        assert!(CacheStore::save(&store, "../p", &c).is_err());
        assert!(store.migrate().unwrap().is_none());
    }

    #[test]
    fn a_profile_keeps_its_starting_point() {
        use crate::domain::{process::ProcessShape, profile::Level};
        let d = tempfile::tempdir().unwrap();
        let store = FileStore::new(d.path().into());
        let mut p = adomap_core::presets::builtin().remove(0);
        p.id = "p".into();
        let level = Level {
            name: "L".into(),
            types: Vec::new(),
            id: Some("Ex.L".into()),
        };
        p.starting_point = Some(ProcessShape {
            levels: Some(vec![level]),
            ..ProcessShape::default()
        });
        ProfileStore::save(&store, &p).unwrap();
        assert_eq!(ProfileStore::load(&store, "p"), Some(p));
    }

    #[test]
    fn a_profile_and_the_version_before_are_one_file() {
        let dir = tempfile::tempdir().unwrap();
        let s = FileStore::new(dir.path().to_path_buf());
        let named = |name: &str| Profile {
            id: "mine".into(),
            name: name.into(),
            ..adomap_core::presets::builtin().remove(0)
        };
        ProfileStore::save(&s, &named("One")).unwrap();
        assert_eq!(s.load_previous("mine"), None);
        s.replace(&named("Two"), &named("One")).unwrap();
        ProfileStore::save(&s, &named("Two, filled")).unwrap();
        assert_eq!(ProfileStore::list(&s), [named("Two, filled")]);
        assert_eq!(s.load_previous("mine"), Some(named("One")));
        ProfileStore::delete(&s, "mine").unwrap();
        assert_eq!(s.load_previous("mine"), None);
    }

    #[test]
    fn a_new_marker_deletes_every_cache_and_hides_data_of_an_earlier_sign_in() {
        let d = tempfile::tempdir().unwrap();
        let store = FileStore::new(d.path().to_path_buf());
        let stamped = |sign_in| Cache {
            sign_in,
            ..Cache::default()
        };
        CacheStore::save(&store, "p", &stamped(0)).unwrap();
        let file = d.path().join("cache/p.json");
        let raw = fs::read_to_string(&file).unwrap();
        fs::write(&file, raw.replace("\"sign_in\":0,", "")).unwrap();
        assert!(CacheStore::load(&store, "p").is_some(), "earlier version");
        fs::write(d.path().join("cache/unknown.json.1.0.tmp"), &raw).unwrap();
        let kept = [
            "Notes.txt",
            "a.json.bak",
            "a.json.old.tmp",
            "sign-in.json.1.0.tmp",
        ];
        for name in kept {
            fs::write(d.path().join(CACHES).join(name), "x").unwrap();
        }
        fs::create_dir(d.path().join("cache/folder.json")).unwrap();
        CacheStore::save(&store, SIGN_IN_ID, &stamped(7)).unwrap();
        let mut left: Vec<String> = fs::read_dir(d.path().join(CACHES))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        let mut expected = kept.to_vec();
        expected.extend(["folder.json", "sign-in.json"]);
        expected.sort();
        assert_eq!(left, expected);
        for (sign_in, readable) in [(0, false), (6, false), (7, true)] {
            CacheStore::save(&store, "p", &stamped(sign_in)).unwrap();
            assert_eq!(CacheStore::load(&store, "p").is_some(), readable);
        }
    }

    #[test]
    fn marks_go_with_the_caches_and_a_broken_file_counts_as_none() {
        let d = tempfile::tempdir().unwrap();
        let store = FileStore::new(d.path().to_path_buf());
        let connection = Connection::default();
        let target = crate::domain::settings::Target::new(connection, "Atlas");
        let marks = |sign_in| Marks::new(&target, sign_in);
        let project = "00000000-0000-4000-8000-000000000001";
        store.save_marks(project, &mut marks(0)).unwrap();
        let file = d.path().join(format!("cache/{project}-mark.json"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&file).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        assert_eq!(store.load_marks(project), Some(marks(0)));
        CacheStore::clear(&store, project);
        assert!(file.exists(), "a cleared cache keeps the reading");

        let marker = Cache {
            sign_in: 7,
            ..Cache::default()
        };
        CacheStore::save(&store, SIGN_IN_ID, &marker).unwrap();
        assert!(!file.exists(), "deleted with the caches");
        store.save_marks(project, &mut marks(6)).unwrap();
        assert!(store.load_marks(project).is_none(), "an earlier sign-in");
        store.save_marks(project, &mut marks(7)).unwrap();
        assert!(store.load_marks(project).is_some());
        fs::write(&file, b"{not json").unwrap();
        assert!(store.load_marks(project).is_none());
        store.clear_marks(project);
        assert!(!file.exists());
        assert!(store.save_marks("../p", &mut marks(7)).is_err());
        assert!(store.load_marks("../p").is_none());
    }

    #[test]
    fn corrupt_cache_is_ignored_and_settings_never_hold_a_token() {
        let d = tempfile::tempdir().unwrap();
        let store = FileStore::new(d.path().to_path_buf());
        fs::create_dir(d.path().join(CACHES)).unwrap();
        fs::write(d.path().join("cache/p.json"), b"{not json").unwrap();
        assert!(CacheStore::load(&store, "p").is_none());
        SettingsStore::save(&store, &Settings::default()).unwrap();
        let raw = fs::read_to_string(d.path().join(SETTINGS))
            .unwrap()
            .to_lowercase();
        assert!(!raw.contains("token"));
    }

    const SETTINGS_V1: &str = r#"{"server_url":"https://tfs.example.com/tfs","collection":"Coll","project":"Atlas","auth":"pat","api_version":"7.0","allow_http":false,"ca_cert_path":"/ca.pem","theme":"dark"}"#;
    const CACHE_V1_JSON: &str = r#"{"server_url":"https://tfs.example.com/tfs","collection":"Coll","project":"Atlas","fetched_at":42,"data":{"items":[],"dependencies":[],"iterations":[],"warnings":[]}}"#;

    fn profile_v1() -> String {
        let mut p = serde_json::to_value(&adomap_core::presets::builtin()[0]).unwrap();
        let o = p.as_object_mut().unwrap();
        o.remove("id");
        o.remove("process_template_id");
        o.insert("format".into(), 1.into());
        o.insert("name".into(), "Detected from Atlas".into());
        o.insert("hidden_states".into(), serde_json::json!(["Removed"]));
        o.insert("wiql_filter".into(), "[System.Tags] CONTAINS 'x'".into());
        serde_json::to_string(&p).unwrap()
    }

    #[test]
    fn migration_from_0_3_keeps_everything_and_a_backup() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(SETTINGS), SETTINGS_V1).unwrap();
        fs::write(dir.join(PROFILE_V1), profile_v1()).unwrap();
        fs::write(dir.join(CACHE_V1), CACHE_V1_JSON).unwrap();
        let store = FileStore::new(dir.to_path_buf());
        assert_eq!(store.migrate().unwrap(), Some(vec![]));

        let s = SettingsStore::load(&store).unwrap();
        let c = &s.connection;
        assert_eq!(
            (
                c.server_url.as_str(),
                c.collection.as_str(),
                c.api_version.as_str(),
                c.ca_cert_path.as_str()
            ),
            ("https://tfs.example.com/tfs", "Coll", "7.0", "/ca.pem")
        );
        assert_eq!(s.theme, crate::domain::settings::Theme::Dark);
        assert_eq!(
            s.legacy_keyring_account.as_deref(),
            Some("https://tfs.example.com/tfs")
        );
        let project = s.active().unwrap();
        assert_eq!((s.projects.len(), project.name.as_str()), (1, "Atlas"));
        assert_eq!(project.overlay.wiql_filter, "[System.Tags] CONTAINS 'x'");

        let profiles = ProfileStore::list(&store);
        assert_eq!(profiles.len(), 1);
        let p = &profiles[0];
        assert_eq!(s.default_profile_id.as_deref(), Some(p.id.as_str()));
        assert_eq!(
            (p.name.as_str(), p.hidden_states.clone()),
            ("Detected from Atlas", vec!["Removed".to_string()])
        );
        p.validate().unwrap();

        let cache = CacheStore::load(&store, &project.id).unwrap();
        assert_eq!((cache.project.as_str(), cache.fetched_at), ("Atlas", 42));

        for (name, was) in [
            (SETTINGS, SETTINGS_V1.to_string()),
            (PROFILE_V1, profile_v1()),
            (CACHE_V1, CACHE_V1_JSON.to_string()),
        ] {
            let backup = fs::read_to_string(dir.join(BACKUP_V1).join(name)).unwrap();
            assert_eq!(backup, was, "{name}");
        }
        assert!(!dir.join(PROFILE_V1).exists() && !dir.join(CACHE_V1).exists());
        assert_eq!(
            store.migrated_from_v1(),
            vec![("Atlas".to_string(), p.id.clone())]
        );
        assert!(store.migrate().unwrap().is_none());
    }

    #[test]
    fn the_0_3_files_are_backed_up_before_anything_can_fail_and_never_overwritten() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let broken = r#"{"theme":"dark"}"#;
        fs::write(dir.join(SETTINGS), broken).unwrap();
        fs::write(dir.join(PROFILE_V1), profile_v1()).unwrap();
        let store = FileStore::new(dir.to_path_buf());
        assert!(store.migrate().is_err());
        let first = dir.join(BACKUP_V1);
        assert_eq!(fs::read_to_string(first.join(SETTINGS)).unwrap(), broken);
        assert_eq!(
            fs::read_to_string(first.join(PROFILE_V1)).unwrap(),
            profile_v1()
        );
        fs::write(dir.join(PROFILE_V1), "changed").unwrap();
        SettingsStore::save(&store, &settings()).unwrap();
        assert_eq!(
            fs::read_to_string(first.join(PROFILE_V1)).unwrap(),
            profile_v1()
        );
        let second = dir.join(format!("{BACKUP_V1}-2"));
        assert_eq!(fs::read_to_string(second.join(SETTINGS)).unwrap(), broken);
        assert_eq!(
            fs::read_to_string(second.join(PROFILE_V1)).unwrap(),
            "changed"
        );
    }

    #[test]
    fn a_migration_that_fails_at_each_launch_keeps_one_backup() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(SETTINGS), r#"{"theme":"dark"}"#).unwrap();
        fs::write(dir.join(PROFILE_V1), profile_v1()).unwrap();
        let store = FileStore::new(dir.to_path_buf());
        let backups = || {
            let mut names: Vec<String> = fs::read_dir(dir)
                .unwrap()
                .flatten()
                .filter_map(|e| e.file_name().into_string().ok())
                .filter(|n| n.starts_with(BACKUP_V1))
                .collect();
            names.sort();
            names
        };
        assert!(store.migrate().is_err());
        assert!(store.migrate().is_err());
        assert_eq!(backups(), vec![BACKUP_V1.to_string()]);
        fs::write(dir.join(PROFILE_V1), "changed").unwrap();
        assert!(store.migrate().is_err());
        assert!(store.migrate().is_err());
        let second = format!("{BACKUP_V1}-2");
        assert_eq!(backups(), vec![BACKUP_V1.to_string(), second.clone()]);
        assert_eq!(
            fs::read_to_string(dir.join(&second).join(PROFILE_V1)).unwrap(),
            "changed"
        );
    }

    #[test]
    fn the_legacy_keyring_account_moves_out_of_settings_json() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let legacy = "https://tfs.example.com/tfs";
        let mut old = serde_json::to_value(settings()).unwrap();
        old.as_object_mut()
            .unwrap()
            .insert(LEGACY_FIELD.into(), legacy.into());
        fs::write(dir.join(SETTINGS), serde_json::to_vec(&old).unwrap()).unwrap();
        let store = FileStore::new(dir.to_path_buf());
        let account = || SettingsStore::load(&store).unwrap().legacy_keyring_account;
        assert_eq!(account().as_deref(), Some(legacy));

        assert!(store.migrate().unwrap().is_none());
        let raw: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join(SETTINGS)).unwrap()).unwrap();
        assert!(raw.get(LEGACY_FIELD).is_none());
        assert!(dir.join(LEGACY_KEY).exists());
        assert_eq!(account().as_deref(), Some(legacy));
        let loaded = SettingsStore::load(&store).unwrap();
        assert!(serde_json::to_value(&loaded)
            .unwrap()
            .get(LEGACY_FIELD)
            .is_none());
        let from_page: Settings = serde_json::from_value(old).unwrap();
        assert_eq!(from_page.legacy_keyring_account, None);
        SettingsStore::save(&store, &loaded).unwrap();
        assert_eq!(account().as_deref(), Some(legacy));
        let forgotten = Settings {
            legacy_keyring_account: None,
            ..loaded
        };
        SettingsStore::save(&store, &forgotten).unwrap();
        assert_eq!(account(), None);
        assert!(!dir.join(LEGACY_KEY).exists());
    }

    fn saved_with_legacy(dir: &Path) -> (FileStore, Settings) {
        let store = FileStore::new(dir.to_path_buf());
        let s = Settings {
            legacy_keyring_account: Some("https://tfs.example.com/tfs".into()),
            ..settings()
        };
        SettingsStore::save(&store, &s).unwrap();
        (store, s)
    }

    #[test]
    fn a_failed_settings_write_keeps_the_legacy_account() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let (store, s) = saved_with_legacy(dir);
        let saved = fs::read(dir.join(SETTINGS)).unwrap();
        fs::remove_file(dir.join(SETTINGS)).unwrap();
        fs::create_dir(dir.join(SETTINGS)).unwrap();
        let cleared = Settings {
            legacy_keyring_account: None,
            ..s.clone()
        };
        assert!(SettingsStore::save(&store, &cleared).is_err());
        fs::remove_dir(dir.join(SETTINGS)).unwrap();
        fs::write(dir.join(SETTINGS), saved).unwrap();
        assert_eq!(SettingsStore::load(&store), Some(s));
    }

    #[test]
    fn a_legacy_record_for_another_connection_is_ignored() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let (store, s) = saved_with_legacy(dir);
        let mut same = s.clone();
        same.connection.server_url.push('/');
        fs::write(dir.join(SETTINGS), serde_json::to_vec(&same).unwrap()).unwrap();
        assert_eq!(SettingsStore::load(&store), Some(same));
        for other in [
            Connection {
                server_url: "https://other.example.net".into(),
                ..s.connection.clone()
            },
            Connection {
                collection: "Other".into(),
                ..s.connection.clone()
            },
        ] {
            let b = Settings {
                connection: other,
                legacy_keyring_account: None,
                ..s.clone()
            };
            fs::write(dir.join(SETTINGS), serde_json::to_vec(&b).unwrap()).unwrap();
            assert_eq!(SettingsStore::load(&store), Some(b));
        }
    }

    #[test]
    fn null_in_settings_json_falls_back_to_the_matching_record() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        let (store, s) = saved_with_legacy(dir);
        let mut old = serde_json::to_value(&s).unwrap();
        old.as_object_mut()
            .unwrap()
            .insert(LEGACY_FIELD.into(), serde_json::Value::Null);
        fs::write(dir.join(SETTINGS), serde_json::to_vec(&old).unwrap()).unwrap();
        assert_eq!(SettingsStore::load(&store), Some(s.clone()));
        assert!(store.migrate().unwrap().is_none());
        let raw: serde_json::Value =
            serde_json::from_slice(&fs::read(dir.join(SETTINGS)).unwrap()).unwrap();
        assert!(raw.get(LEGACY_FIELD).is_none());
        assert_eq!(SettingsStore::load(&store), Some(s));
    }

    #[test]
    fn a_new_backup_is_numbered_after_the_newest() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        fs::write(dir.join(SETTINGS), r#"{"theme":"dark"}"#).unwrap();
        fs::write(dir.join(PROFILE_V1), "a").unwrap();
        let store = FileStore::new(dir.to_path_buf());
        assert!(store.migrate().is_err());
        fs::write(dir.join(PROFILE_V1), "b").unwrap();
        assert!(store.migrate().is_err());
        fs::remove_dir_all(dir.join(BACKUP_V1)).unwrap();
        fs::write(dir.join(PROFILE_V1), "c").unwrap();
        assert!(store.migrate().is_err());
        assert!(store.migrate().is_err());
        let mut names: Vec<String> = fs::read_dir(dir)
            .unwrap()
            .flatten()
            .filter_map(|e| e.file_name().into_string().ok())
            .filter(|n| n.starts_with(BACKUP_V1))
            .collect();
        names.sort();
        assert_eq!(names, [format!("{BACKUP_V1}-2"), format!("{BACKUP_V1}-3")]);
        let third = dir.join(format!("{BACKUP_V1}-3")).join(PROFILE_V1);
        assert_eq!(fs::read_to_string(third).unwrap(), "c");
    }

    #[cfg(unix)]
    #[test]
    fn data_dir_is_0700_and_files_are_0600() {
        use std::os::unix::fs::PermissionsExt;
        let d = tempfile::tempdir().unwrap();
        let dir = d.path().join("data");
        fs::create_dir(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
        let store = FileStore::new(dir.clone());
        SettingsStore::save(&store, &Settings::default()).unwrap();
        let mode = |p: &Path| fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&dir), 0o700);
        assert_eq!(mode(&dir.join(SETTINGS)), 0o600);
    }
}
