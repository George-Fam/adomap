//! Read-only views of the app's files and of the keyring for the CLI. Decorators in the
//! composition root (this binary), not infra adapters: they wrap `FileStore` and the keyring
//! and never write to either.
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

/// `FileStore`, read only, with the selected project active.
///
/// - Settings are read from disk with `active_project` replaced by the selected project's id,
///   so the use cases (which work on the active project) serve the project chosen with
///   `--project`. With `with_team`, that project's team is replaced too (`--team`).
/// - Every save, delete or clear (a refresh learns a project's GUID and process, and caches
///   what it fetched) is kept in memory for this run only. Reads see those changes, so a run
///   stays consistent with itself, and the app's files are never changed: the app may be
///   running and holds its own view of them.
///
/// - Without files (`detached`, a connection given on the command line), nothing is read from
///   disk: the settings are the ones given, and profiles and caches only what this run keeps.
/// - With the team's shared profiles (`use_shared`), the app's profile files are hidden, so
///   the project resolves among the shared ones only.
///
/// Clones share the same state.
#[derive(Clone)]
pub struct SelectedProject {
    files: Option<FileStore>,
    state: Arc<Mutex<Memory>>,
}

#[derive(Default)]
struct Memory {
    /// Id of the selected project; `None` keeps the app's active project.
    selected: Option<String>,
    /// The team for this run (`""`: the whole project); `None` keeps the saved one.
    team: Option<String>,
    /// The settings as last saved in this run.
    settings: Option<Settings>,
    /// Profiles saved (`Some`) or deleted (`None`) in this run, by id.
    profiles: BTreeMap<String, Option<Profile>>,
    /// Caches saved (`Some`) or cleared (`None`) in this run, by project id.
    caches: BTreeMap<String, Option<Cache>>,
    /// Whether the profile files are hidden (`use_shared`).
    hide_profile_files: bool,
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

    /// The active project's team replaced by `team` for this run; `None` keeps the saved one.
    pub fn with_team(self, team: Option<String>) -> Self {
        self.memory().team = team;
        self
    }

    /// No files: `settings` (with their active project) and nothing else.
    pub fn detached(settings: Settings) -> Self {
        SelectedProject {
            files: None,
            state: Arc::new(Mutex::new(Memory {
                settings: Some(settings),
                ..Memory::default()
            })),
        }
    }

    /// The team's shared profiles in place of the profile files, and `settings` (their pins
    /// and defaults the shared ones), for this run.
    pub fn use_shared(&self, settings: Settings, profiles: Vec<Profile>) {
        let mut memory = self.memory();
        memory.settings = Some(settings);
        memory.hide_profile_files = true;
        memory.profiles = profiles
            .into_iter()
            .map(|p| (p.id.clone(), Some(p)))
            .collect();
    }

    /// The profile files, unless hidden.
    fn profile_files(&self, memory: &Memory) -> Option<&FileStore> {
        self.files.as_ref().filter(|_| !memory.hide_profile_files)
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

/// The app's authenticators (`DefaultAuthFactory`) without the interactive Entra ID sign-in
/// the desktop app drives step by step (`AuthFactory::sign_in` keeps its default, `NoToken`):
/// on the command line, `login --entra` signs in.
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
