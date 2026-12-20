//! Settings, process profiles and caches in the application data directory (atomic writes):
//!
//! - `settings.json`: the `Settings` (connection, projects, overlays).
//! - `legacy-keyring.json`: `Settings::legacy_keyring_account`, host-only, while it is set,
//!   with the connection it belongs to.
//! - `profiles/<id>.json`: one process profile each.
//! - `cache/<project id>.json`: the last data of each project.
//!
//! 0.3 kept one `settings.json`, `profile.json` and `cache.json`. `migrate` moves them to
//! this layout once, after copying them as they were to a new `backup-0.3*/` folder, unless
//! the newest backup already holds the same files.
use std::fmt;
use std::fs;
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use crate::domain::cache::Cache;
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::migrate;
use crate::domain::profile::{new_profile_id, Profile};
use crate::domain::settings::{is_valid_id, Connection, Settings};
use crate::services::ports::{CacheStore, ProfileStore, SettingsStore};

const SETTINGS: &str = "settings.json";
/// Host-only record of `Settings::legacy_keyring_account`, which `settings.json` never holds.
/// Builds before it kept that field in `settings.json`, under the same name.
const LEGACY_KEY: &str = "legacy-keyring.json";
const LEGACY_FIELD: &str = "legacy_keyring_account";

/// What `legacy-keyring.json` holds: the 0.3 keyring account and the connection (server and
/// collection) it was recorded for. It applies only to a `settings.json` of that connection,
/// so a record left behind by a failed write never sends one server's token to another.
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

    /// Whether the record is for `connection`, compared as token keys are.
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
/// Files of 0.3, and the backup folder `migrate` copies them to (suffixed when it exists).
const PROFILE_V1: &str = "profile.json";
const CACHE_V1: &str = "cache.json";
const BACKUP_V1: &str = "backup-0.3";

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

/// JSON files in the application data directory (see the module documentation).
#[derive(Clone)]
pub struct FileStore {
    dir: PathBuf,
}

/// Creates (truncating) a file readable by the owner only on Unix.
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

/// Creates the directory; on Unix it is owner-only, even if it already existed.
fn ensure_private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dir, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Makes each temporary file name unique within the process.
static TMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Writes a sibling temporary file, then renames it over `path`. The temporary name carries
/// the process id and a counter, so two writes of the same file never share it.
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

/// `<sub>/<id>.json`, or `None` if `id` cannot name a file.
fn id_file(sub: &str, id: &str) -> Option<String> {
    is_valid_id(id).then(|| format!("{sub}/{id}.json"))
}

impl FileStore {
    pub fn new(dir: PathBuf) -> Self {
        FileStore { dir }
    }

    /// Writes `file` (a path relative to the data directory, at most one folder deep).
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

    /// The `settings.json` of 0.3, if that is what the data directory holds.
    fn settings_v1(&self) -> Option<Vec<u8>> {
        fs::read(self.dir.join(SETTINGS))
            .ok()
            .filter(|bytes| migrate::is_settings_v1(bytes))
    }

    /// Copies the files of 0.3, as they are, into a new folder: `backup-0.3` for the first,
    /// then `backup-0.3-N` numbered after the newest (or the next free one). A backup is never
    /// overwritten. When the newest backup already holds the same files (a migration that
    /// failed at the last launch too), that folder is returned and nothing is copied.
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

    /// The backup folder with the highest number (`backup-0.3` is 1), and that number, if any.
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

    /// Writes `settings.json` (which never holds `legacy_keyring_account`) and the host-only
    /// record of that account, for the settings' connection. The order keeps the account if
    /// either write fails: a record being set is written first (it applies only to a
    /// `settings.json` of its connection), a record being cleared is removed last.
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

    /// The account of the host-only record, if it is for `connection`.
    fn legacy_record(&self, connection: &Connection) -> Option<String> {
        let record: LegacyRecord = self.read_json(LEGACY_KEY)?;
        record
            .is_for(connection)
            .then_some(record.legacy_keyring_account)
    }

    /// The settings, with `legacy_keyring_account` from `settings.json` when a build before
    /// the host-only record wrote it there as a string (it wins: such a build may have run
    /// last, and kept it only for that connection), else from the record of that connection.
    /// A `null` there, as those builds wrote it when unset, counts as missing. The second
    /// value says whether `settings.json` held the field.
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

    /// Moves the files of 0.3 (`settings.json` without a format, `profile.json`,
    /// `cache.json`) to this layout, once: one connection, one project with the profile's
    /// WIQL filter in its overlay, and one process profile, the collection default. The old
    /// files are first copied, before anything is read, to a new backup folder
    /// (`backup_v1`); `settings.json` is written last, so an interrupted migration runs again
    /// on the next launch. `None` when there was nothing to migrate; otherwise what the user
    /// should know (`migrate::Migrated::notes`).
    ///
    /// A `settings.json` of this layout that still holds `legacy_keyring_account` has it moved
    /// to its host-only record, for that connection. Run at launch, before anything else reads or writes the
    /// settings; if that fails, `load` still reads it and the next save moves it.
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
        // The cache keeps its shape; only the file moves.
        let old_cache = fs::read(self.dir.join(CACHE_V1));
        if let (Some(project), Ok(bytes)) = (migrated.settings.active(), old_cache) {
            if let Some(file) = id_file(CACHES, &project.id) {
                self.write_json(&file, &bytes)?;
            }
        }
        self.write_settings(&migrated.settings)?;
        // Both are in the backup now.
        let _ = fs::remove_file(self.dir.join(PROFILE_V1));
        let _ = fs::remove_file(self.dir.join(CACHE_V1));
        Ok(Some(migrated.notes))
    }

    /// What the 0.3 files kept in each backup folder (`backup-0.3*`) said, as `migrate` reads
    /// them: the project's name and the id the migration gives the 0.3 profile. Only backups
    /// with both. Read at each launch, so the migrated project is recognised until its process
    /// is learnt (`AppService::with_migrated_projects`).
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
    /// `None` until settings have been saved once (first launch), and while the files of 0.3
    /// are not migrated.
    fn load(&self) -> Option<Settings> {
        self.read_settings().map(|(settings, _)| settings)
    }

    /// Never replaces a `settings.json` of 0.3 (a migration that failed) without a backup of
    /// the 0.3 files first.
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
        let file = id_file(PROFILES, &profile.id)
            .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "Invalid process profile id."))?;
        let bytes = serde_json::to_vec_pretty(profile).map_err(|e| StoreError(e.to_string()))?;
        Ok(self.write_json(&file, &bytes)?)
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
        self.read_json(&id_file(CACHES, project_id)?)
    }

    fn save(&self, project_id: &str, cache: &Cache) -> Result<(), AppError> {
        let file = id_file(CACHES, project_id)
            .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "Invalid project id."))?;
        let bytes = serde_json::to_vec(cache).map_err(|e| StoreError(e.to_string()))?;
        Ok(self.write_json(&file, &bytes)?)
    }

    fn clear(&self, project_id: &str) {
        if let Some(file) = id_file(CACHES, project_id) {
            let _ = fs::remove_file(self.dir.join(file));
        }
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
            fetched_at: 42,
            data: Snapshot::default(),
            history: Default::default(),
        };
        CacheStore::save(&store, "p", &c).unwrap();
        assert_eq!(CacheStore::load(&store, "p"), Some(c.clone()));
        store.clear("p");
        assert!(CacheStore::load(&store, "p").is_none());
        // An id that could leave the folder names no file.
        assert!(CacheStore::save(&store, "../p", &c).is_err());
        assert!(store.migrate().unwrap().is_none());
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

    /// Synthetic files as 0.3 wrote them.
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
        // Recognised at each launch from the backup.
        assert_eq!(
            store.migrated_from_v1(),
            vec![("Atlas".to_string(), p.id.clone())]
        );
        // Once only.
        assert!(store.migrate().unwrap().is_none());
    }

    #[test]
    fn the_0_3_files_are_backed_up_before_anything_can_fail_and_never_overwritten() {
        let d = tempfile::tempdir().unwrap();
        let dir = d.path();
        // Settings 0.3 could not have written: the migration fails.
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
        // Saving new settings over them backs them up again, in a new folder.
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
        // Two launches.
        assert!(store.migrate().is_err());
        assert!(store.migrate().is_err());
        assert_eq!(backups(), vec![BACKUP_V1.to_string()]);
        // Other files: a new backup, then that one is the newest.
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
        // As a build before the host-only record wrote it.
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
        // The page neither receives nor sends it.
        let loaded = SettingsStore::load(&store).unwrap();
        assert!(serde_json::to_value(&loaded)
            .unwrap()
            .get(LEGACY_FIELD)
            .is_none());
        let from_page: Settings = serde_json::from_value(old).unwrap();
        assert_eq!(from_page.legacy_keyring_account, None);
        // Kept across saves; forgotten (as once the token is moved) by saving it unset.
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

    /// `settings()` with a 0.3 account, saved: `settings.json` and its record.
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
        // `settings.json` cannot be replaced (a folder is in the way).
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
        // Same server and collection, written differently: still that connection's.
        let mut same = s.clone();
        same.connection.server_url.push('/');
        fs::write(dir.join(SETTINGS), serde_json::to_vec(&same).unwrap()).unwrap();
        assert_eq!(SettingsStore::load(&store), Some(same));
        // Another server, or another collection: the record (as a failed save could leave it)
        // does not apply, so its token is never moved to that connection.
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
        // As a build before the record writes it, after a downgrade.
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
        // The user deletes the first backup; other files then fail at two launches.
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
