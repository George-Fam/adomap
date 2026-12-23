use std::collections::BTreeMap;
use std::sync::{Arc, Mutex, MutexGuard};

use adomap_app::domain::cache::Cache;
use adomap_app::domain::error::AppError;
use adomap_app::domain::profile::Profile;
use adomap_app::domain::secret::Secret;
use adomap_app::domain::settings::{Connection, Settings};
use adomap_app::infra::auth::DefaultAuthFactory;
use adomap_app::infra::file_store::FileStore;
use adomap_app::services::ports::{
    AuthFactory, Authenticator, CacheStore, ProfileStore, SecretStore, SettingsStore,
};

// Writes stay in memory because the desktop app owns the files on disk, except cache writes
// enabled via `writing_caches` for `login` and `logout` (clearing saved data and updating `cache/sign-in.json`).
#[derive(Clone)]
pub struct SelectedProject {
    files: Option<FileStore>,
    state: Arc<Mutex<Memory>>,
}

#[derive(Default)]
struct Memory {
    selected: Option<String>,
    team: Option<String>,
    settings: Option<Settings>,
    profiles: BTreeMap<String, Option<Profile>>,
    caches: BTreeMap<String, Option<Cache>>,
    hide_profile_files: bool,
    write_caches: bool,
}

impl SelectedProject {
    pub fn new(files: FileStore, selected: Option<String>) -> Self {
        SelectedProject {
            files: Some(files),
            state: Arc::new(Mutex::new(Memory {
                selected,
                ..Memory::default()
            })),
        }
    }

    pub fn with_team(self, team: Option<String>) -> Self {
        self.memory().team = team;
        self
    }

    pub fn writing_caches(self) -> Self {
        self.memory().write_caches = true;
        self
    }

    fn cache_files(&self, memory: &Memory) -> Option<&FileStore> {
        self.files.as_ref().filter(|_| memory.write_caches)
    }

    pub fn detached(settings: Settings) -> Self {
        SelectedProject {
            files: None,
            state: Arc::new(Mutex::new(Memory {
                settings: Some(settings),
                ..Memory::default()
            })),
        }
    }

    pub fn use_shared(&self, settings: Settings, profiles: Vec<Profile>) {
        let mut memory = self.memory();
        memory.settings = Some(settings);
        memory.hide_profile_files = true;
        memory.profiles = profiles
            .into_iter()
            .map(|p| (p.id.clone(), Some(p)))
            .collect();
    }

    fn profile_files(&self, memory: &Memory) -> Option<&FileStore> {
        self.files.as_ref().filter(|_| !memory.hide_profile_files)
    }

    fn memory(&self) -> MutexGuard<'_, Memory> {
        adomap_core::lock_unpoisoned(&self.state)
    }
}

impl SettingsStore for SelectedProject {
    fn load(&self) -> Option<Settings> {
        let memory = self.memory();
        if let Some(settings) = &memory.settings {
            return Some(settings.clone());
        }
        let mut settings = SettingsStore::load(self.files.as_ref()?)?;
        if let Some(id) = &memory.selected {
            // Even if the project is gone (removed in the app meanwhile): then no project is
            // active and the use case says so, instead of serving another project.
            settings.active_project = Some(id.clone());
        }
        if let Some(team) = &memory.team {
            let active = settings.active_project.clone();
            if let Some(p) = settings
                .projects
                .iter_mut()
                .find(|p| Some(&p.id) == active.as_ref())
            {
                p.team = team.trim().to_string();
            }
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
        let mut list: Vec<Profile> = self
            .profile_files(&memory)
            .map(ProfileStore::list)
            .unwrap_or_default()
            .into_iter()
            .filter(|p| !memory.profiles.contains_key(&p.id))
            .collect();
        list.extend(memory.profiles.values().flatten().cloned());
        list
    }
    fn load(&self, id: &str) -> Option<Profile> {
        let memory = self.memory();
        match memory.profiles.get(id) {
            Some(p) => p.clone(),
            None => self
                .profile_files(&memory)
                .and_then(|f| ProfileStore::load(f, id)),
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
            None => self
                .files
                .as_ref()
                .and_then(|f| CacheStore::load(f, project_id)),
        }
    }
    fn save(&self, project_id: &str, cache: &Cache) -> Result<(), AppError> {
        let mut memory = self.memory();
        if let Some(files) = self.cache_files(&memory) {
            return CacheStore::save(files, project_id, cache);
        }
        memory
            .caches
            .insert(project_id.to_string(), Some(cache.clone()));
        Ok(())
    }
    fn clear(&self, project_id: &str) {
        let mut memory = self.memory();
        if let Some(files) = self.cache_files(&memory) {
            return CacheStore::clear(files, project_id);
        }
        memory.caches.insert(project_id.to_string(), None);
    }
}

// Keeps set/delete in memory (e.g. legacy 0.3 token migration) so the keyring stays untouched.
pub struct ReadOnlySecrets<K> {
    keyring: K,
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
        adomap_core::lock_unpoisoned(&self.changed)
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

// Omits DefaultAuthFactory::sign_in (leaving the NoToken default): the CLI signs in via
// `login --entra`, not the desktop app's interactive flow.
#[derive(Clone, Copy, Default)]
pub struct CliAuth;

impl AuthFactory for CliAuth {
    fn authenticator(
        &self,
        connection: &Connection,
        token: Option<Secret>,
    ) -> Result<Box<dyn Authenticator>, AppError> {
        DefaultAuthFactory.authenticator(connection, token)
    }

    fn sign_out(&self, connection: &Connection) {
        DefaultAuthFactory.sign_out(connection);
    }
}
