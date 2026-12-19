//! Read-only views of the app's files and of the keyring for the CLI. Decorators in the
//! composition root (this binary), not infra adapters: they wrap `FileStore` and the keyring
//! and never write to either.
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};

use adomap_lib::domain::cache::Cache;
use adomap_lib::domain::error::AppError;
use adomap_lib::domain::profile::Profile;
use adomap_lib::domain::secret::Secret;
use adomap_lib::domain::settings::Settings;
use adomap_lib::infra::file_store::FileStore;
use adomap_lib::services::ports::{CacheStore, ProfileStore, SecretStore, SettingsStore};

/// `FileStore`, read only, with the selected project active.
///
/// - Settings are read from disk with `active_project` replaced by the selected project's id,
///   so the use cases (which work on the active project) serve the project chosen with
///   `--project`.
/// - Every save, delete or clear (a refresh learns a project's GUID and process, and caches
///   what it fetched) is kept in memory for this run only. Reads see those changes, so a run
///   stays consistent with itself, and the app's files are never changed: the app may be
///   running and holds its own view of them.
///
/// Clones share the same state.
#[derive(Clone)]
pub struct SelectedProject {
    files: FileStore,
    state: Arc<Mutex<Memory>>,
}

#[derive(Default)]
struct Memory {
    /// Id of the selected project; `None` keeps the app's active project.
    selected: Option<String>,
    /// The settings as last saved in this run.
    settings: Option<Settings>,
    /// Profiles saved (`Some`) or deleted (`None`) in this run, by id.
    profiles: BTreeMap<String, Option<Profile>>,
    /// Caches saved (`Some`) or cleared (`None`) in this run, by project id.
    caches: BTreeMap<String, Option<Cache>>,
}

impl SelectedProject {
    pub fn new(files: FileStore, selected: Option<String>) -> Self {
        SelectedProject {
            files,
            state: Arc::new(Mutex::new(Memory {
                selected,
                ..Memory::default()
            })),
        }
    }

    fn memory(&self) -> MutexGuard<'_, Memory> {
        self.state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl SettingsStore for SelectedProject {
    fn load(&self) -> Option<Settings> {
        let memory = self.memory();
        if let Some(settings) = &memory.settings {
            return Some(settings.clone());
        }
        let mut settings = SettingsStore::load(&self.files)?;
        if let Some(id) = &memory.selected {
            // Even if the project is gone (removed in the app meanwhile): then no project is
            // active and the use case says so, instead of serving another project.
            settings.active_project = Some(id.clone());
        }
        Some(settings)
    }

    fn save(&self, settings: &Settings) -> Result<(), AppError> {
        self.memory().settings = Some(settings.clone());
        Ok(())
    }
}

impl ProfileStore for SelectedProject {
    fn list(&self) -> Vec<Profile> {
        let memory = self.memory();
        let mut list: Vec<Profile> = ProfileStore::list(&self.files)
            .into_iter()
            .filter(|p| !memory.profiles.contains_key(&p.id))
            .collect();
        list.extend(memory.profiles.values().flatten().cloned());
        list
    }
    fn load(&self, id: &str) -> Option<Profile> {
        match self.memory().profiles.get(id) {
            Some(p) => p.clone(),
            None => ProfileStore::load(&self.files, id),
        }
    }
    fn save(&self, profile: &Profile) -> Result<(), AppError> {
        self.memory()
            .profiles
            .insert(profile.id.clone(), Some(profile.clone()));
        Ok(())
    }
    fn delete(&self, id: &str) -> Result<(), AppError> {
        self.memory().profiles.insert(id.to_string(), None);
        Ok(())
    }
}

impl CacheStore for SelectedProject {
    fn load(&self, project_id: &str) -> Option<Cache> {
        match self.memory().caches.get(project_id) {
            Some(c) => c.clone(),
            None => CacheStore::load(&self.files, project_id),
        }
    }
    fn save(&self, project_id: &str, cache: &Cache) -> Result<(), AppError> {
        self.memory()
            .caches
            .insert(project_id.to_string(), Some(cache.clone()));
        Ok(())
    }
    fn clear(&self, project_id: &str) {
        self.memory().caches.insert(project_id.to_string(), None);
    }
}

/// The keyring, read only: a decorator in the composition root, like `SelectedProject`.
///
/// `get` reads the entry asked for, so the service's fallback to a token saved by 0.3 (under
/// `Settings::legacy_keyring_account`) works. A `set` or `delete` (the service moves such a
/// token to the connection's key when a request needs it) is kept in memory for this run only:
/// the keyring, which the app also reads, stays as it was.
pub struct ReadOnlySecrets<K> {
    keyring: K,
    /// Entries set (`Some`) or deleted (`None`) in this run, by key.
    changed: Mutex<BTreeMap<String, Option<Secret>>>,
}

impl<K: SecretStore> ReadOnlySecrets<K> {
    pub fn new(keyring: K) -> Self {
        ReadOnlySecrets {
            keyring,
            changed: Mutex::new(BTreeMap::new()),
        }
    }

    fn changed(&self) -> MutexGuard<'_, BTreeMap<String, Option<Secret>>> {
        self.changed
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl<K: SecretStore> SecretStore for ReadOnlySecrets<K> {
    fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
        if let Some(entry) = self.changed().get(key) {
            return Ok(entry.clone());
        }
        self.keyring.get(key)
    }
    fn set(&self, key: &str, token: &str) -> Result<(), AppError> {
        self.changed()
            .insert(key.to_string(), Some(Secret::new(token)));
        Ok(())
    }
    fn delete(&self, key: &str) -> Result<(), AppError> {
        self.changed().insert(key.to_string(), None);
        Ok(())
    }
}
