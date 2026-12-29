use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use adomap_core::azure_devops::history::forget_shared_reads;
use adomap_core::lock_unpoisoned;

use crate::domain::cache::{Cache, SIGN_IN_ID};
use crate::domain::dto::{
    AppSnapshot, ProfileSummary, ProjectInfo, Refreshed, SettingsForm, TeamInfo,
};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::history::{plan, HistoryCache, HistoryRequest, HistoryResult};
use crate::domain::mark::{Marks, ReadMark};
use crate::domain::profile::{new_profile_id, Detection, Profile};
use crate::domain::profile_rules::{
    adopt_profiles, apply_save, asks_profile, check_delete, fill_new_fields, filled_notice,
    needs_new_fields, plan_save, previous_pin, process_exceptions, process_reach, profile_role,
    tidy_declined, SaveScope,
};
use crate::domain::secret::Secret;
use crate::domain::settings::{
    is_provisional_id, is_valid_id, resolve_profile, AuthKind, Connection, ProfileSource,
    ProjectEntry, ProjectOverlay, Settings, Target,
};
use crate::services::held_sign_in::HeldSignIn;
use crate::services::ports::{
    AuthExchange, AuthFactory, Authenticator, AzureDevOpsClient, BoxFuture, CacheStore,
    ProfileStore, SecretStore, SettingsStore,
};
use crate::services::unix_now;

pub struct AppService<S, A, K, F> {
    source: S,
    auth: A,
    secrets: K,
    files: F,
    // Serializes keyring, settings and profile read-modify-write; never held across network requests.
    write_lock: Mutex<()>,
    // Last sign-in marker observed by this process; a mismatch means another process changed the sign-in.
    sign_in: AtomicU64,
    // Projects the server answered for without full GUID/process; avoids repeating lookups until settings change.
    failed_lookups: Mutex<HashSet<String>>,
    // Projects migrated from 0.3 whose process is still unknown; only these may adopt a processless collection default.
    migrated: Mutex<HashSet<String>>,
    // Projects added since the start whose process is not known yet: the first lookup decides about
    // the question for a new project.
    added: Mutex<HashSet<String>>,
    field_lists: Mutex<HashMap<String, BTreeSet<String>>>,
    // By project; in memory only, because a process can be renamed.
    process_names: Mutex<HashMap<String, String>>,
    // By project: moves to another process that no successful refresh has told the page yet.
    untold_moves: Mutex<HashMap<String, String>>,
    // Profiles whose new fields were told since the app started.
    told_fills: Mutex<HashSet<String>>,
    // Retains dropped history caches by scope so switching a project's team and back avoids refetching (#159).
    parked_history: Mutex<Vec<(String, HistoryCache)>>,
    warnings: Vec<String>,
    held: Arc<HeldSignIn>,
}

const PARKED_SCOPES: usize = 4;

/// The project that a profile is saved for, as the page knows it.
#[derive(Default)]
pub struct SaveFor {
    /// `None`: the active one.
    pub id: Option<String>,
    /// The save is refused if the project has another process by now. `None`: not checked.
    pub process: Option<String>,
}

impl From<&str> for SaveFor {
    fn from(id: &str) -> Self {
        SaveFor {
            id: Some(id.into()),
            process: None,
        }
    }
}

pub fn sign_in_marker<F: CacheStore>(files: &F) -> u64 {
    CacheStore::load(files, SIGN_IN_ID).map_or(0, |c| c.sign_in)
}

fn history_scope(target: &Target, overlay: &ProjectOverlay, profile: &Profile) -> String {
    serde_json::to_string(&(
        &target.connection.server_url,
        &target.connection.collection,
        &target.project,
        target.team.trim(),
        overlay,
        profile,
    ))
    .unwrap_or_default()
}

fn invalid(e: impl ToString) -> AppError {
    AppError::new(ErrorCode::InvalidInput, e.to_string())
}

fn active(settings: &Settings) -> Result<&ProjectEntry, AppError> {
    settings
        .active()
        .ok_or_else(|| invalid("No project is selected yet."))
}

// None when the page asks about another project or team than the active one.
fn active_target<'a>(
    settings: &'a Settings,
    project_id: &str,
    team: &str,
) -> Option<(&'a ProjectEntry, Target)> {
    let project = settings.active().filter(|p| p.id == project_id)?;
    let target = settings.target(project);
    (target.team == team.trim()).then_some((project, target))
}

fn resolve(
    settings: &Settings,
    project: &ProjectEntry,
    profiles: &[Profile],
) -> Option<(Profile, ProfileSource)> {
    let r = resolve_profile(settings, project, |id| profiles.iter().any(|p| p.id == id))?;
    let profile = profiles.iter().find(|p| p.id == r.profile_id)?.clone();
    Some((profile, r.source))
}

fn needs_learning(project: &ProjectEntry) -> bool {
    is_provisional_id(&project.id) || project.process_template_id.is_empty()
}

// Unicode lowercase to match `provisional_project_id` and the page.
fn same_project_name(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

fn lookup_key(settings: &Settings, id: &str) -> String {
    format!("{}\n{}", settings.connection.token_key(), id)
}

fn field_list_key(settings: &Settings, project: &ProjectEntry) -> String {
    let process = match project.process_template_id.as_str() {
        "" => &project.id,
        t => t,
    };
    lookup_key(settings, process)
}

fn apply_learnt(settings: &mut Settings, id: &str, info: &ProjectInfo) -> Option<String> {
    let guid = info.id.to_ascii_lowercase();
    let take_guid = is_provisional_id(id)
        && is_valid_id(&guid)
        && !settings.projects.iter().any(|p| p.id == guid);
    let entry = settings.projects.iter_mut().find(|p| p.id == id)?;
    let template = info.process_template_id.to_ascii_lowercase();
    let learnt_template = entry.process_template_id.is_empty() && !template.is_empty();
    if learnt_template {
        entry.process_template_id = template;
    }
    if take_guid {
        entry.id = guid.clone();
        if settings.active_project.as_deref() == Some(id) {
            settings.active_project = Some(guid);
        }
    }
    (learnt_template || take_guid).then(|| entry.id.clone())
}

fn saved(profiles: &[Profile]) -> impl Fn(&str) -> bool + '_ {
    |id| profiles.iter().any(|p| p.id == id)
}

fn mark_new(settings: &mut Settings, id: &str, profiles: &[Profile]) {
    let Some(at) = settings.projects.iter().position(|p| p.id == id) else {
        return;
    };
    let asks = asks_profile(settings, &settings.projects[at], saved(profiles));
    settings.projects[at].ask_profile = asks;
}

// Best effort: if saving fails, settings still reference the profile as the process default.
fn save_adopted<F: ProfileStore>(files: &F, adopted: &[Profile]) {
    for profile in adopted {
        let _ = ProfileStore::save(files, profile);
    }
}

impl<S, A, K, F> AppService<S, A, K, F>
where
    S: AzureDevOpsClient,
    A: AuthFactory,
    K: SecretStore + Sync,
    F: SettingsStore + ProfileStore + CacheStore + Sync,
{
    pub fn new(source: S, auth: A, secrets: K, files: F) -> Self {
        let sign_in = AtomicU64::new(sign_in_marker(&files));
        AppService {
            source,
            auth,
            secrets,
            files,
            write_lock: Mutex::new(()),
            sign_in,
            failed_lookups: Mutex::new(HashSet::new()),
            migrated: Mutex::new(HashSet::new()),
            added: Mutex::default(),
            field_lists: Mutex::new(HashMap::new()),
            process_names: Mutex::new(HashMap::new()),
            untold_moves: Mutex::default(),
            told_fills: Mutex::default(),
            parked_history: Mutex::new(Vec::new()),
            warnings: Vec::new(),
            held: Arc::default(),
        }
    }

    // On for the macOS desktop app only.
    pub fn holding_sign_in(mut self, on: bool) -> Self {
        self.held = Arc::new(HeldSignIn::new(on));
        self
    }

    // The person asked for a refresh or to try again, so a refused sign-in may be read from the
    // keyring once more.
    pub fn ask_again(&self) {
        self.held.ask_again();
    }

    fn saved_secret(&self, key: &str) -> Result<Option<Secret>, AppError> {
        self.held
            .get(key, || self.current_sign_in(), || self.secrets.get(key))
    }

    pub fn with_warnings(mut self, warnings: Vec<String>) -> Self {
        self.warnings = warnings;
        self
    }

    /// Call at each launch so a migrated project whose first lookup failed can still adopt its profile later.
    pub fn with_migrated_projects(self, legacy: &[(String, String)]) -> Self {
        if let Some(s) = SettingsStore::load(&self.files) {
            let profiles = ProfileStore::list(&self.files);
            let unadopted_default = |id: &str| {
                s.default_profile_id.as_deref() == Some(id)
                    && profiles
                        .iter()
                        .any(|p| p.id == id && p.process_template_id.is_empty())
            };
            let ids = s
                .projects
                .iter()
                .filter(|p| p.profile_id.is_none() && p.process_template_id.is_empty())
                .filter(|p| {
                    legacy.iter().any(|(name, profile)| {
                        same_project_name(name, &p.name) && unadopted_default(profile)
                    })
                })
                .map(|p| p.id.clone())
                .collect::<Vec<_>>();
            self.migrated().extend(ids);
        }
        self
    }

    fn migrated(&self) -> MutexGuard<'_, HashSet<String>> {
        lock_unpoisoned(&self.migrated)
    }

    fn added(&self) -> MutexGuard<'_, HashSet<String>> {
        lock_unpoisoned(&self.added)
    }

    fn lock_writes(&self) -> MutexGuard<'_, ()> {
        lock_unpoisoned(&self.write_lock)
    }

    fn failed_lookups(&self) -> MutexGuard<'_, HashSet<String>> {
        lock_unpoisoned(&self.failed_lookups)
    }

    fn parked_history(&self) -> MutexGuard<'_, Vec<(String, HistoryCache)>> {
        lock_unpoisoned(&self.parked_history)
    }

    fn park_history(&self, scope: String, history: HistoryCache) {
        if history.entries.is_empty() {
            return;
        }
        let mut parked = self.parked_history();
        parked.retain(|(s, _)| *s != scope);
        parked.push((scope, history));
        let extra = parked.len().saturating_sub(PARKED_SCOPES);
        parked.drain(..extra);
    }

    fn take_parked_history(&self, scope: &str) -> Option<HistoryCache> {
        let mut parked = self.parked_history();
        let at = parked.iter().position(|(s, _)| s == scope)?;
        Some(parked.remove(at).1)
    }

    fn field_lists(&self) -> MutexGuard<'_, HashMap<String, BTreeSet<String>>> {
        lock_unpoisoned(&self.field_lists)
    }

    fn process_names(&self) -> MutexGuard<'_, HashMap<String, String>> {
        lock_unpoisoned(&self.process_names)
    }

    fn told_fills(&self) -> MutexGuard<'_, HashSet<String>> {
        lock_unpoisoned(&self.told_fills)
    }

    fn untold_moves(&self) -> MutexGuard<'_, HashMap<String, String>> {
        lock_unpoisoned(&self.untold_moves)
    }

    fn process_name(&self, settings: &Settings, project: &ProjectEntry) -> Option<String> {
        let key = lookup_key(settings, &project.id);
        self.process_names().get(&key).cloned()
    }

    // The caller holds the write lock for the sign-in that asked.
    fn keep_process_name(&self, settings: &Settings, project_id: &str, name: &str) {
        if !name.is_empty() {
            let key = lookup_key(settings, &project_id.to_ascii_lowercase());
            self.process_names().insert(key, name.to_string());
        }
    }

    fn settings(&self) -> Result<Settings, AppError> {
        SettingsStore::load(&self.files).ok_or_else(|| invalid("Settings are not configured yet."))
    }

    // Captures settings and sign-in marker together before reading credentials so any later change is detected.
    fn start(&self) -> Result<(Settings, u64), AppError> {
        let _guard = self.lock_writes();
        Ok((self.settings()?, self.current_sign_in()))
    }

    // Rejects data fetched under an older sign-in and holds write_lock until the caller stores its result.
    fn same_sign_in(&self, sign_in: u64) -> Result<MutexGuard<'_, ()>, AppError> {
        let guard = self.lock_writes();
        if self.current_sign_in() == sign_in {
            return Ok(guard);
        }
        forget_shared_reads();
        Err(changed_during_request())
    }

    // Caller holds write_lock. Saving a new marker invalidates and deletes earlier cache files.
    fn forget_account_data(&self) -> Result<u64, AppError> {
        // Timestamp + PID avoids cross-process collisions while staying below 2^53 for JS readers.
        let unique = unix_now() * 1_000_000 + u64::from(std::process::id() % 1_000_000);
        let last = sign_in_marker(&self.files);
        let marker = Cache {
            sign_in: unique.max(last.wrapping_add(1)),
            ..Cache::default()
        };
        let saved = CacheStore::save(&self.files, SIGN_IN_ID, &marker);
        self.current_sign_in();
        self.forget_memory();
        saved.map(|()| marker.sign_in)
    }

    fn forget_memory(&self) {
        self.held.forget();
        forget_shared_reads();
        self.parked_history().clear();
        self.failed_lookups().clear();
        self.field_lists().clear();
        self.process_names().clear();
        self.untold_moves().clear();
    }

    fn current_sign_in(&self) -> u64 {
        let now = sign_in_marker(&self.files);
        if self.sign_in.swap(now, Ordering::SeqCst) != now {
            self.forget_memory();
        }
        now
    }

    // Clears cached data before storing the token (so a failure never pairs the new credential with old data)
    // and again after (to invalidate any concurrent read another process started with the old credential).
    pub fn store_token(&self, connection: &Connection, token: &Secret) -> Result<(), AppError> {
        let _guard = self.lock_writes();
        self.store_token_locked(connection, token)
    }

    fn store_token_locked(&self, connection: &Connection, token: &Secret) -> Result<(), AppError> {
        let key = match connection.auth {
            AuthKind::Entra => connection.entra_token_key(),
            _ => connection.token_key(),
        };
        self.forget_account_data()?;
        self.secrets.set(&key, token.expose())?;
        let sign_in = self.forget_account_data()?;
        self.held.hold_saved(&key, sign_in, token);
        Ok(())
    }

    fn has_token(&self, settings: &Settings) -> bool {
        let found = |key: &str| matches!(self.saved_secret(key), Ok(Some(_)));
        if settings.connection.auth == AuthKind::Entra {
            return found(&settings.connection.entra_token_key());
        }
        // A failed read of the current key still checks the 0.3 key, unlike `read_pat_token`.
        found(&settings.connection.token_key())
            || settings
                .legacy_keyring_account
                .as_deref()
                .is_some_and(found)
    }

    fn forget_legacy_key(&self, legacy: &str) -> Result<(), AppError> {
        match SettingsStore::load(&self.files) {
            Some(mut s) if s.legacy_keyring_account.as_deref() == Some(legacy) => {
                s.legacy_keyring_account = None;
                SettingsStore::save(&self.files, &s)
            }
            _ => Ok(()),
        }
    }

    fn token(&self, settings: &Settings) -> Result<Option<Secret>, AppError> {
        let _guard = self.lock_writes();
        if let Some(token) = self.saved_secret(&settings.connection.token_key())? {
            return Ok(Some(token));
        }
        let Some(legacy) = settings.legacy_keyring_account.as_deref() else {
            return Ok(None);
        };
        let token = self.saved_secret(legacy)?;
        if let Some(t) = &token {
            self.secrets
                .set(&settings.connection.token_key(), t.expose())?;
        }
        // If the delete fails, the key is kept so `clear_token` deletes the entry later.
        if self.secrets.delete(legacy).is_ok() {
            self.forget_legacy_key(legacy)?;
        }
        Ok(token)
    }

    async fn authenticator(
        &self,
        settings: &Settings,
        sign_in: u64,
    ) -> Result<AuthHandle<'_, K, F>, AppError> {
        self.authenticator_with(settings, sign_in, false).await
    }

    async fn authenticator_with(
        &self,
        settings: &Settings,
        sign_in: u64,
        code_sign_in: bool,
    ) -> Result<AuthHandle<'_, K, F>, AppError> {
        let connection = &settings.connection;
        let token = match connection.auth {
            AuthKind::Pat => self.token(settings)?.ok_or_else(|| {
                AppError::new(ErrorCode::NoToken, "No access token saved for this server.")
            })?,
            AuthKind::Windows => {
                return Ok(AuthHandle {
                    auth: self.auth.authenticator(connection, None)?,
                    sign_in,
                    keep: None,
                })
            }
            AuthKind::Entra => {
                return self
                    .entra_authenticator(settings, sign_in, code_sign_in)
                    .await
            }
        };
        if !self.held.is_on() {
            return Ok(AuthHandle {
                auth: self.auth.authenticator(connection, Some(token))?,
                sign_in,
                keep: None,
            });
        }
        self.watched(connection, connection.token_key(), token, sign_in)
    }

    fn watched(
        &self,
        connection: &Connection,
        key: String,
        stored: Secret,
        sign_in: u64,
    ) -> Result<AuthHandle<'_, K, F>, AppError> {
        let inner = self.auth.authenticator(connection, Some(stored.clone()))?;
        let keep = Arc::new(Keep {
            secrets: &self.secrets,
            files: &self.files,
            held: &self.held,
            write_lock: &self.write_lock,
            key,
            sign_in,
            saved: Mutex::new(stored.clone()),
            stored: stored.clone(),
            asks: self.held.asks(),
            refused: AtomicBool::new(false),
        });
        Ok(AuthHandle {
            auth: Box::new(Watched {
                inner,
                keep: keep.clone(),
                used: Mutex::new(stored),
            }),
            sign_in,
            keep: Some(keep),
        })
    }

    async fn entra_authenticator(
        &self,
        settings: &Settings,
        mut sign_in: u64,
        code_sign_in: bool,
    ) -> Result<AuthHandle<'_, K, F>, AppError> {
        let connection = &settings.connection;
        let key = connection.entra_token_key();
        let stored = self.saved_secret(&key)?;
        let refresh_token = match stored {
            Some(token) => token,
            None => {
                let token = self.auth.sign_in(connection, code_sign_in).await?;
                let _guard = self.same_sign_in(sign_in)?;
                self.store_token_locked(connection, &token)?;
                sign_in = self.current_sign_in();
                token
            }
        };
        let handle = self.watched(connection, key, refresh_token, sign_in)?;
        // On an error, the handle is dropped here: a refused refresh token is deleted.
        handle.renew(None).await?;
        Ok(handle)
    }

    pub fn load_state(&self) -> AppSnapshot {
        let mut settings = SettingsStore::load(&self.files);
        // The read can last minutes, during which adomap-cli can change the connection.
        // The loop holds the answer for the settings it shows, and the cache is loaded only
        // after it, so no data of another connection or account can show.
        let has_token = loop {
            let found = settings.as_ref().is_some_and(|s| self.has_token(s));
            let read_for = settings.map(|s| s.connection);
            settings = SettingsStore::load(&self.files);
            if settings.as_ref().map(|s| &s.connection) == read_for.as_ref() {
                break found;
            }
        };
        self.snapshot(settings, has_token)
    }

    // Same state without a keyring read, so has_token is always false in it.
    pub fn peek_state(&self) -> AppSnapshot {
        self.snapshot(SettingsStore::load(&self.files), false)
    }

    fn snapshot(&self, settings: Option<Settings>, has_token: bool) -> AppSnapshot {
        let profiles = ProfileStore::list(&self.files);
        let active = settings.as_ref().and_then(|s| s.active().map(|p| (s, p)));
        let resolved = active.and_then(|(s, p)| resolve(s, p, &profiles));
        let cache = active.and_then(|(s, p)| {
            CacheStore::load(&self.files, &p.id).filter(|c| c.is_for(&s.target(p)))
        });
        let summaries = profiles
            .iter()
            .map(|profile| ProfileSummary {
                id: profile.id.clone(),
                name: profile.name.clone(),
                process_template_id: profile.process_template_id.clone(),
                projects: settings
                    .iter()
                    .flat_map(|s| {
                        s.projects.iter().filter(|p| {
                            resolve_profile(s, p, |id| profiles.iter().any(|x| x.id == id))
                                .is_some_and(|r| r.profile_id == profile.id)
                        })
                    })
                    .map(|p| p.id.clone())
                    .collect(),
                current: Some(profile.clone().into()),
                previous: ProfileStore::load_previous(&self.files, &profile.id).map(Into::into),
            })
            .collect();
        let (mut profile, profile_source) = resolved.unzip();
        if let (Some((s, p)), Some(profile)) = (active, &mut profile) {
            self.with_new_fields(s, p, profile);
        }
        let process_projects = active
            .map(|(s, p)| process_reach(s, p, saved(&profiles)))
            .unwrap_or_default();
        let process_exceptions = active
            .map(|(s, p)| process_exceptions(s, p, saved(&profiles)))
            .unwrap_or_default();
        let profile_role = active.and_then(|(s, p)| profile_role(s, p, saved(&profiles)));
        let process_name = active.and_then(|(s, p)| self.process_name(s, p));
        let projects = || settings.iter().flat_map(|s| &s.projects);
        let project_names = projects().map(|p| (p.id.clone(), p.name.clone())).collect();
        let project_hidden_types = projects()
            .filter(|p| !p.overlay.hidden_types.is_empty())
            .map(|p| (p.id.clone(), p.overlay.hidden_types.clone()))
            .collect();
        AppSnapshot {
            settings,
            has_token,
            profile,
            profile_source,
            profile_role,
            process_projects,
            process_exceptions,
            project_names,
            project_hidden_types,
            process_name,
            profiles: summaries,
            fetched_at: cache.as_ref().map(|c| c.fetched_at),
            data: cache.map(|c| c.data),
            warnings: self.warnings.clone(),
        }
    }

    async fn learn_active(
        &self,
        settings: Settings,
        auth: &AuthHandle<'_, K, F>,
        explicit: bool,
    ) -> Settings {
        let Some(project) = settings.active() else {
            return settings;
        };
        if !needs_learning(project) {
            return settings;
        }
        let key = lookup_key(&settings, &project.id);
        if !explicit && self.failed_lookups().contains(&key) {
            return settings;
        }
        let old_id = project.id.clone();
        let by_name = is_provisional_id(&old_id);
        let query = if by_name { &project.name } else { &old_id };
        let reply = self
            .source
            .project_info(&settings.connection, query, auth.as_ref())
            .await;
        let answered = match &reply {
            Ok(_) => true,
            Err(e) => e.code == ErrorCode::NotFound,
        };
        let found = reply
            .ok()
            .filter(|info| !by_name || same_project_name(&info.name, &project.name));
        // Applied to the settings as saved now: reading the token, or the page, may have
        // changed them during the request.
        let Ok(_guard) = self.same_sign_in(auth.sign_in) else {
            return settings;
        };
        if let Some(info) = &found {
            self.keep_process_name(&settings, &info.id, &info.process_name);
        }
        let Some(mut fresh) = SettingsStore::load(&self.files) else {
            return settings;
        };
        let before = fresh.clone();
        let learnt = found.and_then(|info| apply_learnt(&mut fresh, &old_id, &info));
        let done = fresh
            .projects
            .iter()
            .find(|p| Some(&p.id) == learnt.as_ref() || p.id == old_id)
            .is_some_and(|p| !needs_learning(p));
        // Under both ids: a refresh after the GUID was learnt (but not the process) looks the
        // project up by its GUID.
        let keys = [
            key,
            lookup_key(&fresh, learnt.as_deref().unwrap_or(&old_id)),
        ];
        {
            let mut failed = self.failed_lookups();
            for k in keys {
                if done {
                    failed.remove(&k);
                } else if answered {
                    failed.insert(k);
                }
            }
        }
        let Some(new_id) = learnt else {
            return fresh;
        };
        let migrated = {
            let mut m = self.migrated();
            if m.contains(&old_id) {
                m.insert(new_id.clone());
                vec![new_id.clone()]
            } else {
                Vec::new()
            }
        };
        let profiles = ProfileStore::list(&self.files);
        let adopted = adopt_profiles(&mut fresh, &profiles, &migrated, saved(&profiles));
        if done && self.added().remove(&old_id) {
            mark_new(&mut fresh, &new_id, &profiles);
        } else if new_id != old_id && self.added().remove(&old_id) {
            self.added().insert(new_id.clone());
        }
        if SettingsStore::save(&self.files, &fresh).is_err() {
            return before;
        }
        save_adopted(&self.files, &adopted);
        // The last map stays shown under the new id until the next fetch replaces it.
        if new_id != old_id {
            if let Some(cache) = CacheStore::load(&self.files, &old_id) {
                let _ = CacheStore::save(&self.files, &new_id, &cache);
            }
            CacheStore::clear(&self.files, &old_id);
            if let Some(mut marks) = self.files.load_marks(&old_id) {
                let _ = self.files.save_marks(&new_id, &mut marks);
            }
            self.files.clear_marks(&old_id);
        }
        // Projects that now resolve to another profile (e.g. a new process default) were
        // drawn with the old one.
        let uses = |s: &Settings, p: &ProjectEntry| {
            resolve_profile(s, p, |id| profiles.iter().any(|x| x.id == id)).map(|r| r.profile_id)
        };
        for (old, new) in before.projects.iter().zip(&fresh.projects) {
            if uses(&before, old) != uses(&fresh, new) {
                CacheStore::clear(&self.files, &new.id);
            }
        }
        fresh
    }

    pub async fn refresh(&self) -> Result<Refreshed, AppError> {
        self.refresh_with(false).await
    }

    pub async fn refresh_with(&self, code_sign_in: bool) -> Result<Refreshed, AppError> {
        let (settings, sign_in) = self.start()?;
        let known = !needs_learning(active(&settings)?);
        let auth = self
            .authenticator_with(&settings, sign_in, code_sign_in)
            .await?;
        let made_for = settings.connection.clone();
        // First, because the process decides which profile is used and filled.
        let settings = if known {
            self.follow_move(settings, &auth).await?
        } else {
            self.learn_active(settings, &auth, false).await
        };
        same_connection(&made_for, &settings)?;
        let project = active(&settings)?;
        let key = lookup_key(&settings, &project.id);
        let untold = self.untold_moves().get(&key).cloned();
        let with_move = |mut e: AppError| {
            if let Some(told) = &untold {
                e.message = format!("{told} {}", e.message);
                e.moved = Some(told.clone());
            }
            e
        };
        let profiles = ProfileStore::list(&self.files);
        let (profile, _) = resolve(&settings, project, &profiles).ok_or_else(|| {
            with_move(AppError::new(
                ErrorCode::NoProfile,
                "No process profile yet: detect it or load a preset.",
            ))
        })?;
        let target = settings.target(project);
        let scope = history_scope(&target, &project.overlay, &profile);
        let (profile, filled) = self
            .fill_profile(&settings, project, &target, profile, &auth)
            .await;
        let data = self
            .source
            .fetch_all(&target, &profile, &project.overlay, auth.as_ref())
            .await;
        auth.main_answer(settings.connection.auth, &data);
        let data = data.map_err(with_move)?;
        let fetched_at = unix_now();
        let _guard = self.same_sign_in(auth.sign_in)?;
        // Past snapshots stay valid across refreshes of the same target, and come back with
        // the scope a settings save dropped (a team switched back).
        let history = CacheStore::load(&self.files, &project.id)
            .filter(|c| c.is_for(&target))
            .map(|c| c.history)
            .or_else(|| self.take_parked_history(&scope))
            .unwrap_or_default();
        CacheStore::save(
            &self.files,
            &project.id,
            &Cache {
                server_url: settings.connection.server_url.clone(),
                collection: settings.connection.collection.clone(),
                project: project.name.clone(),
                team: target.team.clone(),
                lane_teams: target.lane_teams.clone(),
                sign_in: auth.sign_in,
                fetched_at,
                data: data.clone(),
                history,
            },
        )?;
        let moved = self.untold_moves().remove(&key);
        let first = !filled.is_empty() && self.told_fills().insert(profile.id.clone());
        let notice = first.then(|| filled_notice(&filled));
        Ok(Refreshed {
            data,
            fetched_at,
            profile: (!filled.is_empty()).then_some(profile),
            moved: moved.is_some().then_some(true),
            notice: match (moved, notice) {
                (Some(moved), Some(filled)) => Some(format!("{moved} {filled}")),
                (moved, filled) => moved.or(filled),
            },
        })
    }

    // Asks for the process of a project that adomap knows, and saves the new one after a move. No
    // profile and no default changes. `Err`: the server is not there, or it refuses the Windows
    // account, which can count as a wrong password. So nothing else is asked then.
    async fn follow_move(
        &self,
        settings: Settings,
        auth: &AuthHandle<'_, K, F>,
    ) -> Result<Settings, AppError> {
        let project = active(&settings)?;
        let connection = &settings.connection;
        let reply = self
            .source
            .project_process(connection, &project.id, auth.as_ref())
            .await;
        let (template, name) = match reply {
            Ok(found) => found,
            Err(e) => {
                let windows = connection.auth == AuthKind::Windows && e.code == ErrorCode::Auth;
                let stops = windows || matches!(e.code, ErrorCode::Network | ErrorCode::Tls);
                return if stops { Err(e) } else { Ok(settings) };
            }
        };
        let _guard = self.same_sign_in(auth.sign_in)?;
        self.keep_process_name(&settings, &project.id, &name);
        // The page may have saved the settings during the request.
        let Some(mut now) = SettingsStore::load(&self.files) else {
            return Ok(settings);
        };
        same_connection(connection, &now)?;
        let Some(at) = now.projects.iter().position(|p| p.id == project.id) else {
            return Ok(now);
        };
        if template.is_empty() || template == now.projects[at].process_template_id {
            return Ok(now);
        }
        let profiles = ProfileStore::list(&self.files);
        let used = |s: &Settings| {
            let found = resolve_profile(s, &s.projects[at], saved(&profiles));
            found.map(|r| (r.profile_id, r.source))
        };
        let before = used(&now);
        now.projects[at].process_template_id = template;
        if now.projects[at].ask_profile {
            mark_new(&mut now, &project.id, &profiles);
        }
        SettingsStore::save(&self.files, &now)?;
        let after = used(&now);
        let id = |u: &Option<(String, ProfileSource)>| u.as_ref().map(|(id, _)| id.clone());
        if id(&before) != id(&after) {
            // Drawn with the profile of the old process.
            CacheStore::clear(&self.files, &project.id);
        }
        let uses = match after.map(|(_, source)| source) {
            Some(ProfileSource::Pinned) => " It keeps its profile.".to_string(),
            Some(ProfileSource::ProcessDefault) => {
                " It now uses the profile of that process.".to_string()
            }
            Some(ProfileSource::CollectionDefault) => format!(
                " That process has no profile yet, so {} uses the collection default.",
                project.name
            ),
            None => String::new(),
        };
        let process = match name.as_str() {
            "" => "another process".to_string(),
            name => format!("the {name} process"),
        };
        let told = format!("{} moved to {process} in Azure DevOps.{uses}", project.name);
        let key = lookup_key(&now, &project.id);
        self.untold_moves().insert(key, told);
        Ok(now)
    }

    // Names of the fields that the profile gets for this visit. It is not saved: the page asks first.
    fn with_new_fields(
        &self,
        settings: &Settings,
        project: &ProjectEntry,
        profile: &mut Profile,
    ) -> Vec<&'static str> {
        if profile.id.is_empty() {
            return Vec::new();
        }
        let lists = self.field_lists();
        let names = lists.get(&field_list_key(settings, project));
        let presets = adomap_core::presets::builtin();
        names.map_or_else(Vec::new, |n| fill_new_fields(profile, &presets, n))
    }

    async fn fill_profile(
        &self,
        settings: &Settings,
        project: &ProjectEntry,
        target: &Target,
        mut profile: Profile,
        auth: &AuthHandle<'_, K, F>,
    ) -> (Profile, Vec<&'static str>) {
        let presets = adomap_core::presets::builtin();
        if profile.id.is_empty() || !needs_new_fields(&profile, &presets) {
            return (profile, Vec::new());
        }
        let key = field_list_key(settings, project);
        if !self.field_lists().contains_key(&key) {
            let Ok(names) = self.source.field_names(target, auth.as_ref()).await else {
                return (profile, Vec::new());
            };
            let Ok(_guard) = self.same_sign_in(auth.sign_in) else {
                return (profile, Vec::new());
            };
            self.field_lists().insert(key, names);
            // As it is saved now: the page may have saved it during the request.
            profile = ProfileStore::load(&self.files, &profile.id).unwrap_or(profile);
        }
        let filled = self.with_new_fields(settings, project, &mut profile);
        (profile, filled)
    }

    pub async fn learn_project(&self) -> Result<AppSnapshot, AppError> {
        let (settings, sign_in) = self.start()?;
        let Ok(project) = active(&settings) else {
            return Ok(self.load_state());
        };
        if needs_learning(project) {
            let auth = self.authenticator(&settings, sign_in).await?;
            self.learn_active(settings, &auth, true).await;
        } else if self.process_name(&settings, project).is_none() {
            let auth = self.authenticator(&settings, sign_in).await?;
            // Quiet, as before: the page only wants the name.
            let _ = self.follow_move(settings, &auth).await;
        }
        Ok(self.load_state())
    }

    pub async fn detect_profile(&self) -> Result<Detection, AppError> {
        let (settings, sign_in) = self.start()?;
        active(&settings)?;
        let auth = self.authenticator(&settings, sign_in).await?;
        let made_for = settings.connection.clone();
        let settings = self.learn_active(settings, &auth, true).await;
        same_connection(&made_for, &settings)?;
        let target = settings.target(active(&settings)?);
        let presets = adomap_core::presets::builtin();
        let detected = self.source.detect(&target, auth.as_ref(), &presets).await;
        auth.main_answer(settings.connection.auth, &detected);
        detected
    }

    /// For the comparison with the saved profile. Its failure says nothing about the token: only a
    /// refresh or a detection judges that.
    pub async fn check_process(&self) -> Result<Detection, AppError> {
        let (settings, sign_in) = self.start()?;
        let target = settings.target(active(&settings)?);
        let auth = self.authenticator(&settings, sign_in).await?;
        let presets = adomap_core::presets::builtin();
        self.source.check(&target, auth.as_ref(), &presets).await
    }

    pub fn save_profile(
        &self,
        mut profile: Profile,
        scope: SaveScope,
        overlay: Option<ProjectOverlay>,
        target: Option<SaveFor>,
    ) -> Result<AppSnapshot, AppError> {
        profile.validate()?;
        tidy_declined(&mut profile);
        let _guard = self.lock_writes();
        let mut settings = SettingsStore::load(&self.files)
            .ok_or_else(|| invalid("Settings are not configured yet."))?;
        let target = target.unwrap_or_default();
        let project = match target.id {
            Some(id) => settings
                .projects
                .iter()
                .find(|p| p.id == id)
                .ok_or_else(|| invalid("This project is not tracked."))?,
            None => active(&settings)?,
        }
        .clone();
        let process = &project.process_template_id;
        let meant = target.process.filter(|p| !p.is_empty());
        if meant.is_some_and(|p| !process.is_empty() && p != *process) {
            let moved = format!("{} moved to another process in Azure DevOps.", project.name);
            return Err(AppError {
                moved: Some(moved.clone()),
                ..invalid(format!("{moved} Your changes were not saved."))
            });
        }
        let mut profiles = ProfileStore::list(&self.files);
        let plan = plan_save(&settings, &project, scope, saved(&profiles))?;
        let old = profiles
            .iter()
            .find(|p| Some(&p.id) == plan.target.as_ref());
        // A draft (detected, preset or imported) can name another process, or none.
        // Pinned: for this project from now on, also when it takes its former own profile back.
        // A project keeps its own profile when it moves: a review for the new process names that one.
        let reviewed = matches!(scope, SaveScope::Project)
            && !process.is_empty()
            && profile.process_template_id == *process;
        let kept = old
            .filter(|_| !plan.pin && !reviewed)
            .map(|p| &p.process_template_id);
        let templates = [kept, Some(&project.process_template_id)];
        if let Some(known) = templates.into_iter().flatten().find(|t| !t.is_empty()) {
            profile.process_template_id = known.clone();
        }
        profile.id = plan.target.clone().unwrap_or_else(|| {
            let mut taken: Vec<&str> = profiles.iter().map(|p| p.id.as_str()).collect();
            // A pin or a default can name a deleted profile: a new one with that id would move its projects.
            taken.extend(
                settings
                    .projects
                    .iter()
                    .filter_map(|p| p.profile_id.as_deref()),
            );
            taken.extend(settings.process_defaults.values().map(String::as_str));
            taken.extend(settings.default_profile_id.as_deref());
            new_profile_id(&profile.name, &taken)
        });
        match old.filter(|old| **old != profile) {
            Some(old) => ProfileStore::replace(&self.files, &profile, old)?,
            None => ProfileStore::save(&self.files, &profile)?,
        }
        profiles.retain(|p| p.id != profile.id);
        profiles.push(profile.clone());
        apply_save(&mut settings, &project, &plan, &profile.id);
        let changed_overlay = overlay.is_some();
        let mut entries = settings.projects.iter_mut();
        if let (Some(o), Some(p)) = (overlay, entries.find(|p| p.id == project.id)) {
            p.overlay = o;
            p.tidy_shown_types();
        }
        SettingsStore::save(&self.files, &settings)?;
        for p in &settings.projects {
            let uses = resolve(&settings, p, &profiles).is_some_and(|(r, _)| r.id == profile.id);
            if uses || (changed_overlay && p.id == project.id) {
                CacheStore::clear(&self.files, &p.id);
            }
        }
        Ok(self.load_state())
    }

    // Only unused profiles (not pinned, resolved, or a default) can be deleted; verified against saved settings.
    pub fn delete_profile(&self, id: &str) -> Result<AppSnapshot, AppError> {
        let _guard = self.lock_writes();
        let profiles = ProfileStore::list(&self.files);
        if !profiles.iter().any(|p| p.id == id) {
            return Err(AppError::new(
                ErrorCode::NotFound,
                "This profile does not exist.",
            ));
        }
        if let Some(s) = SettingsStore::load(&self.files) {
            check_delete(&s, id, saved(&profiles))?;
        }
        ProfileStore::delete(&self.files, id)?;
        Ok(self.load_state())
    }

    pub fn list_presets(&self) -> Vec<Profile> {
        adomap_core::presets::builtin()
    }

    pub async fn list_projects(&self) -> Result<Vec<ProjectInfo>, AppError> {
        let (settings, sign_in) = self.start()?;
        let auth = self.authenticator(&settings, sign_in).await?;
        self.source
            .list_projects(&settings.connection, auth.as_ref())
            .await
    }

    pub async fn list_teams(&self, project_id: &str) -> Result<Vec<TeamInfo>, AppError> {
        let (settings, sign_in) = self.start()?;
        let auth = self.authenticator(&settings, sign_in).await?;
        self.source
            .list_teams(&settings.connection, project_id, auth.as_ref())
            .await
    }

    pub fn check_settings(&self, form: SettingsForm) -> Result<(), AppError> {
        form.settings.normalized().map(drop).map_err(invalid)
    }

    pub fn save_settings(&self, form: SettingsForm) -> Result<AppSnapshot, AppError> {
        let mut settings = form.settings.normalized().map_err(invalid)?;
        {
            let _guard = self.lock_writes();
            let old = SettingsStore::load(&self.files);
            let profiles = ProfileStore::list(&self.files);
            let uses = |s: &Settings, p: &ProjectEntry| {
                resolve_profile(s, p, |id| profiles.iter().any(|x| x.id == id))
                    .map(|r| r.profile_id)
            };
            settings.legacy_keyring_account = old
                .as_ref()
                .filter(|o| {
                    o.connection.server_url == settings.connection.server_url
                        && o.connection.collection == settings.connection.collection
                })
                .and_then(|o| o.legacy_keyring_account.clone());
            // Only a lookup changes a known process: the page can still hold the one before a move.
            for n in &mut settings.projects {
                let mut known = old.iter().flat_map(|o| &o.projects);
                if let Some(p) = known.find(|p| p.id == n.id && !needs_learning(p)) {
                    n.process_template_id = p.process_template_id.clone();
                }
            }
            // A blank token (empty or only whitespace) keeps the stored one.
            let token = form.token.trim();
            let auth_changed = old
                .as_ref()
                .is_none_or(|o| o.connection.auth != settings.connection.auth);
            let signing_in = auth_changed || !token.is_empty();
            if signing_in {
                self.forget_account_data()?;
            }
            // Saving the settings is an action of the person; another server, collection or sign-in
            // method must not leave the old copy in memory.
            self.held.ask_again();
            if old.as_ref().map(|o| &o.connection) != Some(&settings.connection) {
                self.held.forget();
            }
            if !token.is_empty() {
                self.secrets.set(&settings.connection.token_key(), token)?;
                if let Some(legacy) = &settings.legacy_keyring_account {
                    if self.secrets.delete(legacy).is_ok() {
                        settings.legacy_keyring_account = None;
                    }
                }
            }
            let migrated: Vec<String> = {
                let mut m = self.migrated();
                let ids: Vec<String> = settings
                    .projects
                    .iter()
                    .filter(|n| {
                        !n.process_template_id.is_empty()
                            && old.iter().flat_map(|o| &o.projects).any(|p| {
                                p.process_template_id.is_empty()
                                    && m.contains(&p.id)
                                    && (p.id == n.id || same_project_name(&p.name, &n.name))
                            })
                    })
                    .map(|n| n.id.clone())
                    .collect();
                m.extend(ids.iter().cloned());
                ids
            };
            for (o, p) in old
                .iter()
                .flat_map(|o| o.projects.iter().map(move |p| (o, p)))
            {
                if let Some(n) = settings.projects.iter_mut().find(|n| n.id == p.id) {
                    n.previous_profile_id = if n.profile_id == p.profile_id {
                        p.previous_profile_id.clone()
                    } else {
                        previous_pin(o, p, n.profile_id.as_deref(), saved(&profiles))
                    };
                }
            }
            let adopted = adopt_profiles(&mut settings, &profiles, &migrated, saved(&profiles));
            let mut new = Vec::new();
            for n in &mut settings.projects {
                let mut known = old.iter().flat_map(|o| &o.projects);
                // A project typed in by name gets its GUID from the page or a lookup.
                let was = known.find(|p| p.id == n.id || same_project_name(&p.name, &n.name));
                // The page can only answer the question.
                n.ask_profile &= was.is_some_and(|p| p.ask_profile && p.profile_id == n.profile_id);
                if was.is_none() {
                    new.push(n.id.clone());
                }
            }
            for id in new {
                let entry = settings.projects.iter().find(|p| p.id == id);
                if entry.is_some_and(needs_learning) {
                    self.added().insert(id);
                } else {
                    mark_new(&mut settings, &id, &profiles);
                }
            }
            SettingsStore::save(&self.files, &settings)?;
            save_adopted(&self.files, &adopted);
            self.failed_lookups().clear();
            for (o, p) in old
                .iter()
                .flat_map(|o| o.projects.iter().map(move |p| (o, p)))
            {
                let kept = settings.projects.iter().find(|n| n.id == p.id);
                if kept.is_none() {
                    self.files.clear_marks(&p.id);
                }
                if kept.is_none_or(|n| {
                    n.overlay != p.overlay
                        || n.team.trim() != p.team.trim()
                        || uses(&settings, n) != uses(o, p)
                }) {
                    let target = o.target(p);
                    let cache = CacheStore::load(&self.files, &p.id).filter(|c| c.is_for(&target));
                    let profile = resolve(o, p, &profiles).map(|(r, _)| r);
                    if let (true, Some(cache), Some(profile)) = (kept.is_some(), cache, profile) {
                        let scope = history_scope(&target, &p.overlay, &profile);
                        self.park_history(scope, cache.history);
                    }
                    CacheStore::clear(&self.files, &p.id);
                }
            }
            if signing_in {
                let sign_in = self.forget_account_data()?;
                if !token.is_empty() && settings.connection.auth == AuthKind::Pat {
                    let key = settings.connection.token_key();
                    self.held.hold_saved(&key, sign_in, &Secret::new(token));
                }
            }
        }
        Ok(self.load_state())
    }

    pub async fn entra_browser_sign_in<O>(&self, open: O) -> Result<AppSnapshot, AppError>
    where
        O: FnOnce(&str) -> Result<(), AppError> + Send,
    {
        let settings = self.settings()?;
        let connection = &settings.connection;
        if connection.auth != AuthKind::Entra {
            return Err(AppError::new(
                ErrorCode::InvalidInput,
                "Save the settings with Microsoft Entra ID as the authentication first.",
            ));
        }
        let token = self.auth.browser_sign_in(connection, open).await?;
        self.store_token(connection, &token)?;
        Ok(self.load_state())
    }

    pub fn clear_token(&self) -> Result<AppSnapshot, AppError> {
        if let Some(s) = SettingsStore::load(&self.files) {
            self.forget_token(&s.connection)?;
        }
        Ok(self.load_state())
    }

    pub fn forget_token(&self, connection: &Connection) -> Result<bool, AppError> {
        let _guard = self.lock_writes();
        let saved = SettingsStore::load(&self.files);
        let legacy = saved
            .as_ref()
            .filter(|s| s.connection.token_key() == connection.token_key())
            .and_then(|s| s.legacy_keyring_account.clone());
        // The access token held in memory goes too: no request uses it after this.
        self.auth.sign_out(connection);
        let delete = || {
            let mut found = false;
            let keys = [connection.token_key(), connection.entra_token_key()];
            for key in keys.iter().chain(&legacy) {
                found |= matches!(self.secrets.get(key), Ok(Some(_)));
                self.secrets.delete(key)?;
            }
            if let Some(legacy) = &legacy {
                self.forget_legacy_key(legacy)?;
            }
            Ok(found)
        };
        // The marker changes before the deletion too, so another process that saves a renewed
        // token right after it notices the logout. An error here must not stop the deletion.
        let _ = self.forget_account_data();
        let deleted = delete();
        // Still clear cached data if deletion fails; propagate either error.
        self.forget_account_data()?;
        deleted
    }

    /// The reading of the active project's team, or none. Another project or team is refused with none: the page
    /// can only be about the active one.
    pub fn read_mark(&self, project_id: &str, team: &str) -> Option<ReadMark> {
        let settings = SettingsStore::load(&self.files)?;
        let (project, target) = active_target(&settings, project_id, team)?;
        let marks = self.files.load_marks(&project.id)?;
        marks.is_for(&target).then(|| marks.take(team))?
    }

    /// Saves a reading only beside the cache it was made from: the same sign-in, target and fetch.
    pub fn save_mark(
        &self,
        project_id: &str,
        team: &str,
        fetched_at: u64,
        mark: ReadMark,
    ) -> Result<(), AppError> {
        mark.check()?;
        let changed = || {
            AppError::new(
                ErrorCode::InvalidInput,
                "The data changed since it was shown. Refresh and try again.",
            )
        };
        let _guard = self.lock_writes();
        let settings = self.settings()?;
        let (project, target) = active_target(&settings, project_id, team).ok_or_else(changed)?;
        // `load` gives no cache of an earlier sign-in.
        let cache = CacheStore::load(&self.files, &project.id)
            .filter(|c| c.is_for(&target) && c.fetched_at == fetched_at)
            .ok_or_else(changed)?;
        let mut marks = self
            .files
            .load_marks(&project.id)
            .filter(|m| m.is_for(&target))
            .unwrap_or_else(|| Marks::new(&target, cache.sign_in));
        marks.put(team, mark);
        self.files.save_marks(&project.id, &mut marks)?;
        // Another process can change the sign-in at any moment; its deletion may have come just before this write.
        if self.current_sign_in() != cache.sign_in {
            self.files.clear_marks(&project.id);
            return Err(changed_during_request());
        }
        Ok(())
    }

    // Built from settings only, never from server-supplied text.
    pub fn item_url(&self, id: u32) -> Result<String, AppError> {
        let settings = self.settings()?;
        Ok(settings.target(active(&settings)?).item_url(id))
    }
    pub async fn history(&self, request: HistoryRequest) -> Result<HistoryResult, AppError> {
        let planned = plan(&request, unix_now())?;
        let (settings, sign_in) = self.start()?;
        let project = active(&settings)?;
        let profiles = ProfileStore::list(&self.files);
        let (mut profile, _) = resolve(&settings, project, &profiles).ok_or_else(|| {
            AppError::new(
                ErrorCode::NoProfile,
                "No process profile yet: detect it or load a preset.",
            )
        })?;
        self.with_new_fields(&settings, project, &mut profile);
        let mut target = settings.target(project);
        let iteration = request.iteration.clone();
        let mut cached = CacheStore::load(&self.files, &project.id)
            .filter(|c| c.is_for(&target))
            .map(|c| c.history)
            .unwrap_or_default();
        let mut missing: Vec<String> = planned
            .instants
            .iter()
            .filter(|i| cached.get(iteration.as_deref(), i).is_none())
            .cloned()
            .collect();
        let mut fetched = HistoryResult::default();
        if !missing.is_empty() {
            let auth = self.authenticator(&settings, sign_in).await?;
            // A pending Entra sign-in may have completed for a different account, invalidating the cache read above.
            if auth.sign_in != sign_in {
                cached = HistoryCache::default();
                missing.clone_from(&planned.instants);
            }
            target.sign_in = auth.sign_in;
            let ask = HistoryRequest {
                instants: missing,
                iteration: iteration.clone(),
            };
            let answer = self
                .source
                .fetch_history(&target, &profile, &project.overlay, &ask, auth.as_ref())
                .await;
            let _guard = self.same_sign_in(auth.sign_in)?;
            fetched = answer?;
            // Read again: a refresh may have rewritten the cache during the fetch.
            let current = CacheStore::load(&self.files, &project.id).filter(|c| c.is_for(&target));
            let past = fetched.snapshots.iter().filter(|s| s.past);
            if let Some(mut cache) = current.filter(|_| past.clone().next().is_some()) {
                for snapshot in past {
                    cache.history.insert(iteration.clone(), snapshot.clone());
                }
                CacheStore::save(&self.files, &project.id, &cache)?;
            }
        }
        let mut snapshots = Vec::with_capacity(planned.instants.len());
        for instant in &planned.instants {
            let found = fetched
                .snapshots
                .iter()
                .find(|s| &s.instant == instant)
                .or_else(|| cached.get(iteration.as_deref(), instant));
            snapshots.extend(found.cloned());
        }
        let mut future = planned.future;
        future.extend(fetched.future);
        Ok(HistoryResult {
            snapshots,
            future,
            warnings: fetched.warnings,
        })
    }
}

struct AuthHandle<'s, K: SecretStore, F: CacheStore> {
    auth: Box<dyn Authenticator + 's>,
    sign_in: u64,
    keep: Option<Arc<Keep<'s, K, F>>>,
}

struct Keep<'s, K, F> {
    secrets: &'s K,
    files: &'s F,
    held: &'s HeldSignIn,
    write_lock: &'s Mutex<()>,
    key: String,
    sign_in: u64,
    stored: Secret,
    // The token this request last knew to be in the keyring: `stored` until a renewal is saved.
    saved: Mutex<Secret>,
    asks: u64,
    refused: AtomicBool,
}

impl<K: SecretStore, F: CacheStore> Keep<'_, K, F> {
    fn last_saved(&self) -> Secret {
        lock_unpoisoned(&self.saved).clone()
    }

    // Markers only grow, and an unreadable one counts as 0, so a failed read is not a change.
    fn signed_in_elsewhere(&self) -> bool {
        sign_in_marker(self.files) > self.sign_in
    }

    fn entry_is(&self, token: &Secret) -> bool {
        matches!(self.secrets.get(&self.key), Ok(Some(current)) if current == *token)
    }

    // Not for macOS, where each save can ask the person. Errors are dropped: the request goes on
    // with the renewed token, and the save is tried again at the next renewal and at its end.
    fn save_renewed(&self, token: &Secret) {
        let _guard = lock_unpoisoned(self.write_lock);
        // Only over the last token known to be saved: a login or logout since then wins.
        if !self.entry_is(&self.last_saved())
            || self.signed_in_elsewhere()
            || self.secrets.set(&self.key, token.expose()).is_err()
        {
            return;
        }
        // adomap-cli does not share write_lock, so its login or logout can fall between the
        // comparison and the save. Signing in again is better than an account that comes back.
        if self.signed_in_elsewhere() && self.entry_is(token) {
            let _ = self.secrets.delete(&self.key);
        }
        *lock_unpoisoned(&self.saved) = token.clone();
    }
}

impl<'s, K: SecretStore, F: CacheStore> std::ops::Deref for AuthHandle<'s, K, F> {
    type Target = Box<dyn Authenticator + 's>;

    fn deref(&self) -> &Self::Target {
        &self.auth
    }
}

impl<K: SecretStore, F: CacheStore> AuthHandle<'_, K, F> {
    // Only a full refresh or process detection judges a personal access token: a missing scope
    // can cause a 401 on one request while the token still works for others.
    fn main_answer<T>(&self, auth: AuthKind, result: &Result<T, AppError>) {
        let Some(keep) = self.keep.as_ref().filter(|_| auth == AuthKind::Pat) else {
            return;
        };
        match result {
            Ok(_) => keep.held.accepted(&keep.stored),
            Err(e) if e.code == ErrorCode::Auth => {
                keep.held.refuse(&keep.stored, keep.asks);
            }
            Err(_) => {}
        }
    }
}

impl<K: SecretStore, F: CacheStore> Drop for AuthHandle<'_, K, F> {
    fn drop(&mut self) {
        let Some(keep) = &self.keep else {
            return;
        };
        let refused = keep.refused.load(Ordering::SeqCst);
        let rotated = self.auth.new_refresh_token();
        let last_saved = keep.last_saved();
        let rotated = rotated.filter(|token| !refused && *token != last_saved);
        // No change to save, so no keyring read, which could ask a question.
        if !refused && rotated.is_none() {
            return;
        }
        if let Some(token) = rotated.as_ref().filter(|_| !keep.held.is_on()) {
            return keep.save_renewed(token);
        }
        let _guard = lock_unpoisoned(keep.write_lock);
        // On macOS, keep renewed tokens in memory first to avoid asking at each renewal.
        let used = rotated.as_ref().unwrap_or(&keep.stored);
        let go_on = match &rotated {
            Some(token) => keep.held.save_due(token),
            None => keep.held.refuse(used, keep.asks),
        };
        if keep.held.is_on() && !go_on {
            return;
        }
        let saved = keep.held.saved_for(used);
        let saved = saved.unwrap_or(last_saved);
        // Only while the entry is still the one this use case started with: a Forget token or
        // a new sign-in since then wins.
        // The comparison reads the keyring itself, never the copy in memory: the copy could hide
        // that another program replaced the entry.
        let current = keep.secrets.get(&keep.key);
        let unchanged = matches!(&current, Ok(Some(current)) if *current == saved);
        // Errors are dropped: the stored refresh token stays, which is still usable or
        // refused at the next attempt.
        match rotated {
            Some(token) if unchanged => {
                let done = keep.secrets.set(&keep.key, token.expose()).is_ok();
                keep.held.save_tried(&saved, &token, done);
            }
            // The entry was replaced by another program, so the copy is out of date.
            Some(token) if current.is_ok() => keep.held.forget_token(&token),
            Some(token) => keep.held.save_tried(&saved, &token, false),
            None => {
                // The keychain dialog can stay open for minutes; another request may have renewed
                // the token meanwhile, so check again before deleting a working sign-in.
                let in_use = !keep.held.is_on() || keep.held.saved_for(&keep.stored).is_some();
                if unchanged && in_use && keep.secrets.delete(&keep.key).is_ok() {
                    keep.held.forget_token(&keep.stored);
                }
            }
        }
    }
}

// Security: abort if connection settings changed mid-request so credentials never go to a different target.
fn same_connection(made_for: &Connection, settings: &Settings) -> Result<(), AppError> {
    if settings.connection == *made_for {
        Ok(())
    } else {
        Err(changed_during_request())
    }
}

fn changed_during_request() -> AppError {
    AppError::new(
        ErrorCode::InvalidInput,
        "The connection settings changed during the request. Try again.",
    )
}

struct Watched<'s, K, F> {
    inner: Box<dyn Authenticator>,
    keep: Arc<Keep<'s, K, F>>,
    used: Mutex<Secret>,
}

impl<K: SecretStore + Sync, F: CacheStore + Sync> Authenticator for Watched<'_, K, F> {
    fn begin(&self, host: &str) -> Result<Box<dyn AuthExchange>, AppError> {
        self.inner.begin(host)
    }

    fn renew<'a>(&'a self, rejected: Option<&'a Secret>) -> BoxFuture<'a, Result<bool, AppError>> {
        Box::pin(async move {
            let before = lock_unpoisoned(&self.used).clone();
            let result = self.inner.renew(rejected).await;
            let mut used = lock_unpoisoned(&self.used);
            if matches!(&result, Err(e) if e.code == ErrorCode::NoToken) {
                // A refusal of the token before the last renewal says nothing about the renewed one.
                if self.keep.held.is_on() || *used == before {
                    self.keep.refused.store(true, Ordering::SeqCst);
                }
                return result;
            }
            if let Some(token) = self.inner.new_refresh_token() {
                // Share or save the renewed token at once so a late refusal of the old token
                // cannot delete a working sign-in.
                if self.keep.held.is_on() {
                    self.keep.held.renewed(&used, &token);
                } else if *used != token {
                    // Only a new token clears a refusal: `Ok(true)` can also mean that another
                    // call had already replaced the access token.
                    self.keep.refused.store(false, Ordering::SeqCst);
                    self.keep.save_renewed(&token);
                }
                *used = token;
            }
            result
        })
    }

    fn new_refresh_token(&self) -> Option<Secret> {
        self.inner.new_refresh_token()
    }

    fn services_https_only(&self) -> bool {
        self.inner.services_https_only()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::{BTreeMap, HashMap};
    use std::sync::{RwLock, RwLockReadGuard, RwLockWriteGuard};

    use super::*;
    use crate::domain::dto::ProfileVersion;
    use crate::domain::profile::{ProfileOrigin, PROFILE_FORMAT};
    use crate::domain::profile_rules::ProfileRole;
    use crate::domain::settings::Connection;
    use crate::domain::settings::{Target, Theme};
    use crate::domain::work_item::Snapshot;
    use crate::services::ports::AuthExchange;

    type Meanwhile = Arc<Mutex<Option<Settings>>>;

    #[derive(Default)]
    struct FakeSource {
        lookups: std::sync::atomic::AtomicUsize,
        // Id and name of the process of every project; the id is empty as with the XML model.
        process: Mutex<(String, String)>,
        process_reads: std::sync::atomic::AtomicUsize,
        process_error: Mutex<Option<ErrorCode>>,
        // The fetch fails for this profile.
        unfit: Mutex<Option<(String, ErrorCode)>>,
        fetched_with: Mutex<Vec<String>>,
        down: std::sync::atomic::AtomicBool,
        field_reads: std::sync::atomic::AtomicUsize,
        no_activated: std::sync::atomic::AtomicBool,
        edit_on_lookup: Mutex<Option<(Settings, Meanwhile)>>,
        slow: AtomicBool,
        asked: Mutex<usize>,
    }
    impl FakeSource {
        async fn pause(&self) {
            if self.slow.load(Ordering::SeqCst) {
                tokio::task::yield_now().await;
            }
        }
    }
    impl AzureDevOpsClient for FakeSource {
        async fn fetch_all(
            &self,
            _: &Target,
            profile: &Profile,
            _: &ProjectOverlay,
            _: &dyn Authenticator,
        ) -> Result<Snapshot, AppError> {
            self.pause().await;
            self.fetched_with.lock().unwrap().push(profile.id.clone());
            match &*self.unfit.lock().unwrap() {
                Some((id, code)) if *id == profile.id => Err(AppError::new(*code, "refused")),
                _ => Ok(Snapshot::default()),
            }
        }
        async fn fetch_history(
            &self,
            _: &Target,
            _: &Profile,
            _: &ProjectOverlay,
            request: &HistoryRequest,
            _: &dyn Authenticator,
        ) -> Result<HistoryResult, AppError> {
            self.pause().await;
            *self.asked.lock().unwrap() = request.instants.len();
            Ok(HistoryResult {
                snapshots: request.instants.iter().map(|i| day(i)).collect(),
                ..HistoryResult::default()
            })
        }
        async fn detect(
            &self,
            _: &Target,
            _: &dyn Authenticator,
            _: &[Profile],
        ) -> Result<Detection, AppError> {
            Ok(Detection {
                profile: profile(),
                notes: vec![],
                closest_preset: None,
                custom_text_fields: vec![],
                server_fields: vec![],
                team_hidden_types: vec![],
                link_names: BTreeMap::new(),
                process_per_project: false,
            })
        }
        async fn check(
            &self,
            target: &Target,
            auth: &dyn Authenticator,
            presets: &[Profile],
        ) -> Result<Detection, AppError> {
            self.detect(target, auth, presets).await
        }
        async fn field_names(
            &self,
            _: &Target,
            _: &dyn Authenticator,
        ) -> Result<BTreeSet<String>, AppError> {
            use std::sync::atomic::Ordering::SeqCst;
            self.field_reads.fetch_add(1, SeqCst);
            let mut names = BTreeSet::from(["System.Title".to_string()]);
            if !self.no_activated.load(SeqCst) {
                names.insert(ACTIVATED.to_string());
            }
            Ok(names)
        }
        async fn list_projects(
            &self,
            _: &Connection,
            _: &dyn Authenticator,
        ) -> Result<Vec<ProjectInfo>, AppError> {
            Ok(vec![
                ProjectInfo {
                    id: "0b9e3b5c-1111-4a5b-9c2d-000000000001".into(),
                    name: "Learnt".into(),
                    process_template_id: "t9".into(),
                    process_name: "Synthetic".into(),
                },
                ProjectInfo {
                    id: "0b9e3b5c-1111-4a5b-9c2d-000000000003".into(),
                    name: "Étoile".into(),
                    process_template_id: "t9".into(),
                    process_name: "Synthetic".into(),
                },
                ProjectInfo {
                    id: "0b9e3b5c-1111-4a5b-9c2d-000000000002".into(),
                    name: "Partial".into(),
                    process_template_id: String::new(),
                    process_name: String::new(),
                },
            ])
        }
        async fn project_info(
            &self,
            c: &Connection,
            project: &str,
            auth: &dyn Authenticator,
        ) -> Result<ProjectInfo, AppError> {
            self.lookups
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if let Some((edited, meanwhile)) = self.edit_on_lookup.lock().unwrap().take() {
                *meanwhile.lock().unwrap() = Some(edited);
            }
            if self.down.load(std::sync::atomic::Ordering::SeqCst) {
                return Err(AppError::new(ErrorCode::Network, "unreachable"));
            }
            let list = self.list_projects(c, auth).await?;
            list.into_iter()
                .find(|p| p.name.to_lowercase() == project.to_lowercase() || p.id == project)
                .ok_or_else(|| AppError::new(ErrorCode::NotFound, "missing"))
        }
        async fn project_process(
            &self,
            _: &Connection,
            _: &str,
            _: &dyn Authenticator,
        ) -> Result<(String, String), AppError> {
            self.process_reads.fetch_add(1, Ordering::SeqCst);
            if self.down.load(Ordering::SeqCst) {
                return Err(AppError::new(ErrorCode::Network, "unreachable"));
            }
            match *self.process_error.lock().unwrap() {
                Some(code) => Err(AppError::new(code, "refused")),
                None => Ok(self.process.lock().unwrap().clone()),
            }
        }
        async fn list_teams(
            &self,
            _: &Connection,
            _: &str,
            _: &dyn Authenticator,
        ) -> Result<Vec<TeamInfo>, AppError> {
            Ok(vec![])
        }
    }
    struct NoAuth;
    impl Authenticator for NoAuth {
        fn begin(&self, _: &str) -> Result<Box<dyn AuthExchange>, AppError> {
            unreachable!()
        }
    }
    struct FakeAuth;
    impl AuthFactory for FakeAuth {
        fn authenticator(
            &self,
            c: &Connection,
            token: Option<Secret>,
        ) -> Result<Box<dyn Authenticator>, AppError> {
            if c.auth != AuthKind::Windows {
                assert_eq!(token.unwrap().expose(), "secret");
            }
            Ok(Box::new(NoAuth))
        }
    }
    const ACTIVATED: &str = "Microsoft.VSTS.Common.ActivatedDate";

    fn profile() -> Profile {
        let mut p = adomap_core::presets::builtin()
            .into_iter()
            .find(|p| matches!(&p.origin, ProfileOrigin::Preset { id } if id == "agile"))
            .expect("the Agile preset");
        p.id = String::new();
        p.name = "Test".into();
        p.origin = ProfileOrigin::Preset { id: "test".into() };
        // Tests rely on a profile of no process; do not inherit one from the preset.
        p.process_template_id = String::new();
        p
    }
    // A `RefCell` that is `Sync`, as the stores must be.
    #[derive(Default)]
    struct Shared<T>(RwLock<T>);
    impl<T> Shared<T> {
        fn borrow(&self) -> RwLockReadGuard<'_, T> {
            self.0.read().unwrap()
        }
        fn borrow_mut(&self) -> RwLockWriteGuard<'_, T> {
            self.0.write().unwrap()
        }
        fn set(&self, value: T) {
            *self.borrow_mut() = value;
        }
    }
    impl<T: Copy> Shared<T> {
        fn get(&self) -> T {
            *self.borrow()
        }
    }
    #[derive(Default)]
    struct Mem {
        secrets: Shared<HashMap<String, String>>,
        settings: Shared<Option<Settings>>,
        profiles: Shared<BTreeMap<String, Profile>>,
        previous: Shared<BTreeMap<String, Profile>>,
        cache: Shared<HashMap<String, Cache>>,
        marks: Shared<HashMap<String, Marks>>,
        meanwhile: Meanwhile,
        keyring_down: Shared<bool>,
        keyring_locked: Shared<bool>,
        reads: Shared<usize>,
        writes: Shared<usize>,
        cache_stuck: Shared<bool>,
    }
    struct Fake<'a>(&'a Mem);
    impl SecretStore for Fake<'_> {
        fn get(&self, s: &str) -> Result<Option<Secret>, AppError> {
            self.0.reads.set(self.0.reads.get() + 1);
            if self.0.keyring_locked.get() {
                return Err(AppError::new(ErrorCode::Keyring, "locked"));
            }
            Ok(self.0.secrets.borrow().get(s).map(Secret::new))
        }
        fn set(&self, s: &str, t: &str) -> Result<(), AppError> {
            // The macOS library reads the entry before it replaces it.
            self.0.reads.set(self.0.reads.get() + 1);
            if self.0.keyring_down.get() {
                return Err(AppError::new(ErrorCode::Storage, "keyring"));
            }
            self.0.writes.set(self.0.writes.get() + 1);
            self.0.secrets.borrow_mut().insert(s.into(), t.into());
            Ok(())
        }
        fn delete(&self, s: &str) -> Result<(), AppError> {
            self.0.secrets.borrow_mut().remove(s);
            Ok(())
        }
    }
    impl SettingsStore for Fake<'_> {
        fn load(&self) -> Option<Settings> {
            if let Some(edited) = self.0.meanwhile.lock().unwrap().take() {
                *self.0.settings.borrow_mut() = Some(edited);
            }
            self.0.settings.borrow().clone()
        }
        fn save(&self, s: &Settings) -> Result<(), AppError> {
            *self.0.settings.borrow_mut() = Some(s.clone());
            Ok(())
        }
    }
    impl ProfileStore for Fake<'_> {
        fn list(&self) -> Vec<Profile> {
            self.0.profiles.borrow().values().cloned().collect()
        }
        fn load(&self, id: &str) -> Option<Profile> {
            self.0.profiles.borrow().get(id).cloned()
        }
        fn save(&self, p: &Profile) -> Result<(), AppError> {
            self.0.profiles.borrow_mut().insert(p.id.clone(), p.clone());
            Ok(())
        }
        fn delete(&self, id: &str) -> Result<(), AppError> {
            self.0.profiles.borrow_mut().remove(id);
            Ok(())
        }
        fn load_previous(&self, id: &str) -> Option<Profile> {
            self.0.previous.borrow().get(id).cloned()
        }
        fn replace(&self, p: &Profile, previous: &Profile) -> Result<(), AppError> {
            let mut all = self.0.previous.borrow_mut();
            all.insert(p.id.clone(), previous.clone());
            ProfileStore::save(self, p)
        }
    }
    impl CacheStore for Fake<'_> {
        fn load(&self, id: &str) -> Option<Cache> {
            let cache = self.0.cache.borrow();
            let marker = cache.get(SIGN_IN_ID).map_or(0, |c| c.sign_in);
            cache.get(id).filter(|c| c.sign_in == marker).cloned()
        }
        fn save(&self, id: &str, c: &Cache) -> Result<(), AppError> {
            if self.0.cache_stuck.get() {
                return Err(AppError::new(ErrorCode::Storage, "cache"));
            }
            let mut cache = self.0.cache.borrow_mut();
            if id == SIGN_IN_ID {
                cache.clear();
                self.0.marks.borrow_mut().clear();
            }
            cache.insert(id.into(), c.clone());
            Ok(())
        }
        fn clear(&self, id: &str) {
            if !self.0.cache_stuck.get() {
                self.0.cache.borrow_mut().remove(id);
            }
        }
        fn load_marks(&self, id: &str) -> Option<Marks> {
            let marker = sign_in_marker(self);
            let marks = self.0.marks.borrow().get(id).cloned();
            marks.filter(|m| m.sign_in == marker)
        }
        fn save_marks(&self, id: &str, marks: &mut Marks) -> Result<(), AppError> {
            self.0.marks.borrow_mut().insert(id.into(), marks.clone());
            Ok(())
        }
        fn clear_marks(&self, id: &str) {
            self.0.marks.borrow_mut().remove(id);
        }
    }

    type TestApp<'a> = AppService<FakeSource, FakeAuth, Fake<'a>, Fake<'a>>;
    fn app(mem: &Mem) -> TestApp<'_> {
        AppService::new(FakeSource::default(), FakeAuth, Fake(mem), Fake(mem))
    }

    fn form_for(collection: &str, project: &str, token: &str) -> SettingsForm {
        SettingsForm {
            settings: Settings {
                connection: Connection {
                    server_url: "https://tfs.example.com/tfs/".into(),
                    collection: collection.into(),
                    ..Connection::default()
                },
                projects: vec![ProjectEntry {
                    id: String::new(),
                    name: project.into(),
                    team: String::new(),
                    lane_teams: Vec::new(),
                    profile_id: None,
                    process_template_id: String::new(),
                    overlay: ProjectOverlay::default(),
                    team_units: Default::default(),
                    previous_profile_id: None,
                    ask_profile: false,
                    shown_types: vec![],
                }],
                theme: Theme::System,
                ..Settings::default()
            },
            token: token.into(),
        }
    }

    fn form(token: &str) -> SettingsForm {
        form_for("DefaultCollection", "Demo", token)
    }

    #[test]
    fn checking_settings_refuses_what_saving_would_and_saves_nothing() {
        let mem = Mem::default();
        let app = app(&mem);
        let with = |spn: &str| {
            let mut form = form("");
            form.settings.connection.auth = AuthKind::Windows;
            form.settings.connection.kerberos_spn = Some(spn.into());
            form
        };
        let refused = app.check_settings(with("HTTP/tfs.other.org")).unwrap_err();
        let unsaved = app.save_settings(with("HTTP/tfs.other.org")).unwrap_err();
        assert_eq!(refused.code, ErrorCode::InvalidInput);
        assert_eq!(refused.message, unsaved.message);
        app.check_settings(with("HTTP/tfs01.example.com")).unwrap();
        assert!(app.load_state().settings.is_none());
    }

    #[tokio::test]
    async fn save_detect_then_refresh_fills_the_cache() {
        let mem = Mem::default();
        let app = app(&mem);
        assert!(app.load_state().settings.is_none());
        let snap = app.save_settings(form("secret")).unwrap();
        assert!(snap.has_token && snap.data.is_none() && snap.profile.is_none());
        let settings = snap.settings.unwrap();
        assert_eq!(
            settings.connection.server_url,
            "https://tfs.example.com/tfs"
        );
        assert_eq!(settings.active().unwrap().name, "Demo");
        let detected = app.detect_profile().await.unwrap();
        let snap = app
            .save_profile(detected.profile, SaveScope::Process, None, None)
            .unwrap();
        assert_eq!(snap.profile_source, Some(ProfileSource::Pinned));
        assert_eq!(snap.profiles.len(), 1);
        let saved = snap.settings.unwrap();
        assert_eq!(
            saved.active().unwrap().profile_id,
            Some(snap.profiles[0].id.clone())
        );
        assert_eq!(saved.default_profile_id, Some(snap.profiles[0].id.clone()));
        assert_eq!(
            snap.profiles[0].projects,
            vec![settings.active_project.unwrap()]
        );
        app.refresh().await.unwrap();
        assert!(app.load_state().data.is_some());
        assert_eq!(
            app.item_url(7).unwrap(),
            "https://tfs.example.com/tfs/DefaultCollection/Demo/_workitems/edit/7"
        );
        let mut settings = app.load_state().settings.unwrap();
        settings.projects[0].team = "Team A".into();
        let token = String::new();
        let snap = app.save_settings(SettingsForm { settings, token }).unwrap();
        assert!(snap.data.is_none());
    }

    #[tokio::test]
    async fn a_connection_changed_during_the_lookup_stops_refresh_and_detection() {
        for detect in [false, true] {
            let mem = Mem::default();
            let app = app(&mem);
            app.save_settings(form("secret")).unwrap();
            app.save_profile(profile(), SaveScope::Process, None, None)
                .unwrap();
            let mut edited = mem.settings.borrow().clone().unwrap();
            edited.connection.server_url = "http://dev.azure.com:8080".into();
            edited.connection.allow_http = true;
            *app.source.edit_on_lookup.lock().unwrap() = Some((edited, mem.meanwhile.clone()));
            let err = if detect {
                app.detect_profile().await.unwrap_err()
            } else {
                app.refresh().await.unwrap_err()
            };
            assert_eq!(err.code, ErrorCode::InvalidInput, "{}", err.message);
            assert!(err.message.contains("changed during the request"));
            assert_eq!(app.source.lookups.load(Ordering::SeqCst), 1);
            assert!(app.load_state().data.is_none());
        }
    }

    #[tokio::test]
    async fn a_connection_changed_while_the_keyring_asks_shows_nothing_of_the_old_one() {
        struct ChangesMeanwhile<'a>(&'a Mem, Mutex<Option<Settings>>);
        impl SecretStore for ChangesMeanwhile<'_> {
            fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
                if let Some(other) = self.1.lock().unwrap().take() {
                    *self.0.settings.borrow_mut() = Some(other);
                }
                Fake(self.0).get(key)
            }
            fn set(&self, _: &str, _: &str) -> Result<(), AppError> {
                unreachable!()
            }
            fn delete(&self, _: &str) -> Result<(), AppError> {
                unreachable!()
            }
        }
        let mem = Mem::default();
        let first = app(&mem);
        first.save_settings(form("secret")).unwrap();
        first
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        first.refresh().await.unwrap();
        assert!(first.load_state().data.is_some());
        let mut other = mem.settings.borrow().clone().unwrap();
        other.connection.collection = "Other".into();
        let secrets = ChangesMeanwhile(&mem, Mutex::new(Some(other.clone())));
        let app = AppService::new(FakeSource::default(), FakeAuth, secrets, Fake(&mem));
        let snap = app.load_state();
        assert_eq!(snap.settings.unwrap().connection, other.connection);
        assert!(!snap.has_token && snap.data.is_none());
    }

    #[tokio::test]
    async fn refresh_without_token_or_profile_and_cache_of_other_project_are_refused() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form("")).unwrap();
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::NoToken);
        app.save_settings(form("secret")).unwrap();
        mem.profiles.borrow_mut().clear();
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::NoProfile);
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        app.refresh().await.unwrap();
        assert!(app.load_state().data.is_some());
        assert!(app
            .save_settings(form_for("DefaultCollection", "Other", ""))
            .unwrap()
            .data
            .is_none());
    }

    #[tokio::test]
    async fn saving_a_profile_keeps_its_id_and_stores_the_overlay() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form("secret")).unwrap();
        let saved = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap();
        app.refresh().await.unwrap();
        for p in &mut mem.settings.borrow_mut().as_mut().unwrap().projects {
            p.profile_id = None;
        }
        let overlay = ProjectOverlay {
            wiql_filter: "[x] = 1".into(),
            ..ProjectOverlay::default()
        };
        let snap = app
            .save_profile(
                saved.clone(),
                SaveScope::Process,
                Some(overlay.clone()),
                None,
            )
            .unwrap();
        assert_eq!(snap.profiles.len(), 1);
        assert_eq!(snap.profile.unwrap().id, saved.id);
        assert_eq!(snap.profile_source, Some(ProfileSource::CollectionDefault));
        let project = snap.settings.unwrap().active().unwrap().clone();
        assert_eq!((project.overlay, project.profile_id), (overlay, None));
        assert!(snap.data.is_none(), "the cache is dropped");
    }

    fn old_profile_saved(app: &TestApp<'_>) -> String {
        app.save_settings(form("secret")).unwrap();
        let mut p = profile();
        p.fields.activated_date = None;
        app.save_profile(p, SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap()
            .id
    }

    #[tokio::test]
    async fn refresh_uses_a_new_field_the_server_has_and_leaves_the_saved_profile() {
        use std::sync::atomic::Ordering::SeqCst;
        let mem = Mem::default();
        let app = app(&mem);
        let id = old_profile_saved(&app);
        let r = app.refresh().await.unwrap();
        assert_eq!(
            r.notice.as_deref(),
            Some("Found on the server and used now: Activated date. Open Profile and save to keep this in the profile.")
        );
        let filled = r.profile.unwrap();
        assert_eq!(filled.fields.activated_date.as_deref(), Some(ACTIVATED));
        let saved = mem.profiles.borrow()[&id].clone();
        assert_eq!(saved.fields.activated_date, None);
        let snap = app.load_state();
        assert_eq!(snap.profile, Some(filled.clone()));
        assert_eq!(snap.profiles[0].current.as_ref().unwrap().profile, saved);
        let r = app.refresh().await.unwrap();
        assert_eq!((r.notice, r.profile), (None, Some(filled.clone())));
        assert_eq!(app.source.field_reads.load(SeqCst), 1);
        // Declined, or saved with it: nothing is filled any more.
        let mut declined = saved;
        declined.declined_fields = vec!["activated_date".into()];
        for profile in [declined, filled] {
            app.save_profile(profile, SaveScope::Process, None, None)
                .unwrap();
            assert_eq!(app.refresh().await.unwrap().profile, None);
        }
    }

    #[tokio::test]
    async fn refresh_leaves_a_new_field_unset_when_the_server_lacks_it_and_asks_once() {
        use std::sync::atomic::Ordering::SeqCst;
        let mem = Mem::default();
        let app = app(&mem);
        app.source.no_activated.store(true, SeqCst);
        let id = old_profile_saved(&app);
        let before = mem.profiles.borrow()[&id].clone();
        for _ in 0..2 {
            let r = app.refresh().await.unwrap();
            assert!(r.notice.is_none() && r.profile.is_none());
        }
        assert_eq!(mem.profiles.borrow()[&id], before);
        assert_eq!(app.source.field_reads.load(SeqCst), 1, "once per process");
    }

    #[tokio::test]
    async fn refresh_never_changes_a_field_the_user_set() {
        use std::sync::atomic::Ordering::SeqCst;
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form("secret")).unwrap();
        let mut p = profile();
        p.fields.activated_date = Some("Custom.Started".into());
        let id = app
            .save_profile(p, SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap()
            .id;
        let r = app.refresh().await.unwrap();
        assert!(r.notice.is_none() && r.profile.is_none());
        assert_eq!(
            mem.profiles.borrow()[&id].fields.activated_date.as_deref(),
            Some("Custom.Started")
        );
        assert_eq!(app.source.field_reads.load(SeqCst), 0, "no request");
    }

    fn three_projects() -> SettingsForm {
        let mut f = form("secret");
        let entry = |id: &str, template: &str| ProjectEntry {
            id: id.into(),
            name: id.into(),
            team: String::new(),
            lane_teams: Vec::new(),
            profile_id: None,
            process_template_id: template.into(),
            overlay: ProjectOverlay::default(),
            team_units: Default::default(),
            previous_profile_id: None,
            ask_profile: false,
            shown_types: vec![],
        };
        f.settings.projects = vec![entry("a", "t1"), entry("b", "t1"), entry("c", "t2")];
        f.settings.active_project = Some("a".into());
        f
    }

    #[test]
    fn a_change_for_one_project_reaches_no_other() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(three_projects()).unwrap();
        let used = |snap: &AppSnapshot, id: &str| {
            let of = |p: &&ProfileSummary| p.projects.iter().any(|p| p == id);
            snap.profiles.iter().find(of).map(|p| p.id.clone())
        };
        let save = |name: &str, scope: SaveScope, id: &str| {
            let draft = Profile {
                name: name.into(),
                ..profile()
            };
            app.save_profile(draft, scope, None, Some(id.into()))
                .unwrap()
        };
        let snap = save("Process", SaveScope::Process, "a");
        let process = snap.profile.clone().unwrap();
        assert_eq!(process.process_template_id, "t1");
        assert_eq!(snap.profile_role, Some(ProfileRole::Process));
        assert_eq!(snap.process_projects, ["a", "b"]);
        assert_eq!(used(&snap, "b"), Some(process.id.clone()));
        assert_eq!(used(&snap, "c"), None);
        assert_eq!(snap.settings.unwrap().default_profile_id, None);

        let snap = save("Copy", SaveScope::Project, "a");
        let copy = snap.profile.clone().unwrap();
        assert_ne!(copy.id, process.id);
        assert_eq!(snap.profile_role, Some(ProfileRole::Own));
        assert_eq!(snap.process_projects, ["b"]);
        assert_eq!(snap.process_exceptions, ["a"]);
        assert_eq!(used(&snap, "b"), Some(process.id.clone()));
        assert_eq!(mem.profiles.borrow()[&process.id], process);

        let snap = save("Copy again", SaveScope::Project, "a");
        assert_eq!(snap.profile.unwrap().id, copy.id);
        save("Process again", SaveScope::Process, "a");
        // The same content again is no new version.
        let snap = save("Process again", SaveScope::Process, "a");
        let versions = |snap: &AppSnapshot, id: &str| {
            let summary = snap.profiles.iter().find(|p| p.id == id).unwrap();
            let name = |v: &Option<ProfileVersion>| v.as_ref().unwrap().profile.name.clone();
            [name(&summary.current), name(&summary.previous)]
        };
        assert_eq!(snap.profiles.len(), 2);
        assert_eq!(versions(&snap, &copy.id), ["Copy again", "Copy"]);
        assert_eq!(versions(&snap, &process.id), ["Process again", "Process"]);

        let mut settings = snap.settings.unwrap();
        settings.projects[0].profile_id = None;
        let token = String::new();
        let snap = app.save_settings(SettingsForm { settings, token }).unwrap();
        assert_eq!(snap.profile_role, Some(ProfileRole::Process));
        let entry = snap.settings.as_ref().unwrap().active().unwrap();
        assert_eq!(entry.previous_profile_id.as_ref(), Some(&copy.id));
        let snap = save("Mine again", SaveScope::Project, "a");
        assert_eq!(snap.profiles.len(), 2);
        assert_eq!(versions(&snap, &copy.id), ["Mine again", "Copy again"]);
    }

    #[tokio::test]
    async fn a_profile_saved_before_the_process_is_known_becomes_its_default() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("DefaultCollection", "Learnt", "secret"))
            .unwrap();
        let saved = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        let id = saved.profile.unwrap().id;
        assert!(saved.settings.unwrap().process_defaults.is_empty());
        app.refresh().await.unwrap();
        let snap = app.load_state();
        assert_eq!(snap.profile.unwrap().process_template_id, "t9");
        assert_eq!(snap.settings.unwrap().process_defaults.get("t9"), Some(&id));
        let mem = Mem::default();
        let app = super::tests::app(&mem);
        app.save_settings(form("secret")).unwrap();
        let id = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap()
            .id;
        let mut learnt = form("");
        learnt.settings = app.load_state().settings.unwrap();
        learnt.settings.projects[0].process_template_id = "t1".into();
        let snap = app.save_settings(learnt).unwrap();
        assert_eq!(snap.profile.unwrap().process_template_id, "t1");
        assert_eq!(snap.settings.unwrap().process_defaults.get("t1"), Some(&id));
    }

    #[tokio::test]
    async fn the_process_name_takes_one_request_and_only_when_asked_for() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("DefaultCollection", "Learnt", "secret"))
            .unwrap();
        let snap = app.learn_project().await.unwrap();
        assert_eq!(snap.process_name.as_deref(), Some("Synthetic"));
        let id = snap.settings.unwrap().active_project.unwrap();
        assert_eq!(
            snap.project_names,
            BTreeMap::from([(id, "Learnt".to_string())])
        );
        let app = super::tests::app(&mem);
        *app.source.process.lock().unwrap() = (String::new(), "Synthetic".into());
        let reads = || app.source.process_reads.load(Ordering::SeqCst);
        assert_eq!((app.load_state().process_name, reads()), (None, 0));
        app.source
            .down
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(app.learn_project().await.unwrap().process_name, None);
        app.source
            .down
            .store(false, std::sync::atomic::Ordering::SeqCst);
        for _ in 0..2 {
            let snap = app.learn_project().await.unwrap();
            assert_eq!(snap.process_name.as_deref(), Some("Synthetic"));
        }
        assert_eq!(reads(), 2);
    }

    // Projects a and b are on the process t1, c on t2. Each process has a profile.
    fn two_processes(mem: &Mem) -> (TestApp<'_>, [String; 2]) {
        let app = app(mem);
        app.save_settings(three_projects()).unwrap();
        let save = |id: &str| {
            let draft = Profile {
                name: format!("Process of {id}"),
                ..profile()
            };
            app.save_profile(draft, SaveScope::Process, None, Some(id.into()))
                .unwrap();
            let settings = app.load_state().settings.unwrap();
            let of = settings.projects.iter().find(|p| p.id == id).unwrap();
            settings.process_defaults[&of.process_template_id].clone()
        };
        let ids = ["a", "c"].map(save);
        *app.source.process.lock().unwrap() = ("t1".into(), "First".into());
        (app, ids)
    }

    fn move_to(app: &TestApp<'_>, id: &str, name: &str) {
        *app.source.process.lock().unwrap() = (id.into(), name.into());
    }

    #[tokio::test]
    async fn a_moved_project_follows_the_profile_of_its_new_process() {
        let mem = Mem::default();
        let (app, [first, second]) = two_processes(&mem);
        let r = app.refresh().await.unwrap();
        assert_eq!((r.moved, r.notice), (None, None));
        let mut expected = app.load_state().settings.unwrap();
        // The server has this field, but the refresh no longer uses the old profile.
        let old = |p: &mut Profile| p.fields.activated_date = None;
        old(mem.profiles.borrow_mut().get_mut(&first).unwrap());
        let profiles = mem.profiles.borrow().clone();

        move_to(&app, "t2", "Second");
        let r = app.refresh().await.unwrap();
        let told = "a moved to the Second process in Azure DevOps. It now uses the profile of that process.";
        assert_eq!((r.moved, r.notice.as_deref()), (Some(true), Some(told)));
        let snap = app.load_state();
        assert_eq!(snap.profile.as_ref().unwrap().id, second);
        assert_eq!(snap.process_name.as_deref(), Some("Second"));
        assert_eq!(snap.process_projects, ["a", "c"]);
        assert!(snap.data.is_some());
        // Only the process of this project was saved.
        expected.projects[0].process_template_id = "t2".into();
        assert_eq!(snap.settings.unwrap(), expected);
        assert_eq!(*mem.profiles.borrow(), profiles);
        // A page that still has the old process cannot write it back.
        let mut stale = expected.clone();
        stale.projects[0].process_template_id = "t1".into();
        stale.projects[0].overlay.area_path = "Atlas".into();
        let token = String::new();
        app.save_settings(SettingsForm {
            settings: stale,
            token,
        })
        .unwrap();
        expected.projects[0].overlay.area_path = "Atlas".into();
        assert_eq!(app.load_state().settings.unwrap(), expected);

        let r = app.refresh().await.unwrap();
        assert_eq!((r.moved, r.notice), (None, None));
        let used = app.source.fetched_with.lock().unwrap().clone();
        assert_eq!(used, [first, second.clone(), second]);
        assert_eq!(app.source.process_reads.load(Ordering::SeqCst), 3);
    }

    // Project a has a profile of its own, b uses the one of the process t1.
    fn with_a_choice(mem: &Mem) -> TestApp<'_> {
        let (app, _) = two_processes(mem);
        app.save_profile(profile(), SaveScope::Project, None, None)
            .unwrap();
        app
    }

    fn add(app: &TestApp<'_>, id: &str, name: &str, template: &str) -> ProjectEntry {
        let mut settings = app.load_state().settings.unwrap();
        settings.projects.push(ProjectEntry {
            id: id.into(),
            name: name.into(),
            process_template_id: template.into(),
            profile_id: None,
            // Only the host decides.
            ask_profile: true,
            shown_types: vec![],
            ..settings.projects[1].clone()
        });
        settings.active_project = Some(id.into());
        save_all(app, settings)
    }

    fn save_all(app: &TestApp<'_>, settings: Settings) -> ProjectEntry {
        let token = String::new();
        let snap = app.save_settings(SettingsForm { settings, token }).unwrap();
        snap.settings.unwrap().projects.pop().unwrap()
    }

    #[test]
    fn a_new_project_is_asked_until_somebody_answers() {
        let mem = Mem::default();
        let app = with_a_choice(&mem);
        assert!(add(&app, "new", "New", "t1").ask_profile);
        // Another process has no other profile.
        assert!(!add(&app, "other", "Other", "t2").ask_profile);
        let now = || app.load_state().settings.unwrap();
        let marked = || -> Vec<String> {
            let asked = now().projects.into_iter().filter(|p| p.ask_profile);
            asked.map(|p| p.id).collect()
        };
        // The page cannot ask about a project from before, or by other settings.
        let mut settings = now();
        settings.projects[1].ask_profile = true;
        settings.projects[2].overlay.area_path = "Atlas".into();
        save_all(&app, settings.clone());
        assert_eq!(marked(), ["new"]);
        let save = |scope| {
            app.save_profile(profile(), scope, None, Some("new".into()))
                .unwrap()
        };
        // For all projects of the process: how this one gets its profile is still open.
        save(SaveScope::Process);
        assert_eq!(marked(), ["new"]);
        save(SaveScope::Project);
        assert!(marked().is_empty());

        for answer in [None, Some(now().projects[0].profile_id.clone().unwrap())] {
            let mem = Mem::default();
            let app = with_a_choice(&mem);
            add(&app, "new", "New", "t1");
            let mut settings = app.load_state().settings.unwrap();
            let entry = settings.projects.last_mut().unwrap();
            entry.ask_profile = answer.is_some();
            entry.profile_id = answer;
            assert!(!save_all(&app, settings).ask_profile);
        }
    }

    #[tokio::test]
    async fn a_new_project_that_moves_is_asked_only_where_there_is_a_choice() {
        let mem = Mem::default();
        let app = with_a_choice(&mem);
        assert!(add(&app, "new", "New", "t1").ask_profile);
        move_to(&app, "t2", "Second");
        app.refresh().await.unwrap();
        let settings = app.load_state().settings.unwrap();
        assert!(!settings.active().unwrap().ask_profile);
    }

    #[tokio::test]
    async fn a_new_project_is_asked_once_its_process_is_known() {
        for new in [true, false] {
            let mem = Mem::default();
            let app = with_a_choice(&mem);
            let mut settings = app.load_state().settings.unwrap();
            // The lookup of "Learnt" gives t9. Saved past the page, which cannot change a process.
            let own = settings.projects[0].profile_id.clone().unwrap();
            settings.projects[2].process_template_id = "t9".into();
            settings.projects[1].process_template_id = "t9".into();
            settings.projects[1].profile_id = Some(own);
            let process = settings.process_defaults["t2"].clone();
            settings.process_defaults.insert("t9".into(), process);
            SettingsStore::save(&app.files, &settings).unwrap();
            let id = crate::domain::settings::provisional_project_id("Learnt");
            assert!(!add(&app, &id, "Learnt", "").ask_profile);
            // Later the entry is not new: a restart forgets it.
            let app = if new { app } else { super::tests::app(&mem) };
            app.refresh().await.unwrap();
            let settings = app.load_state().settings.unwrap();
            let entry = settings.active().unwrap();
            assert_eq!(entry.process_template_id, "t9");
            assert_eq!(entry.ask_profile, new);
        }
    }

    #[tokio::test]
    async fn a_moved_project_keeps_a_profile_of_its_own() {
        let mem = Mem::default();
        let (app, _) = two_processes(&mem);
        let own = app
            .save_profile(profile(), SaveScope::Project, None, None)
            .unwrap()
            .profile
            .unwrap();
        move_to(&app, "t2", "");
        let notice = app.refresh().await.unwrap().notice.unwrap();
        let told = "a moved to another process in Azure DevOps. It keeps its profile.";
        assert_eq!(notice, told);
        let snap = app.load_state();
        assert_eq!(snap.profile_role, Some(ProfileRole::Own));
        // It still names the process it was made for.
        assert_eq!(snap.profile.unwrap(), own);
        assert_eq!(own.process_template_id, "t1");
        assert_eq!(
            *app.source.fetched_with.lock().unwrap(),
            *std::slice::from_ref(&own.id)
        );

        // A change of it does not change that, a review for the new process does.
        for (process, saved) in [("", "t1"), ("t2", "t2")] {
            let mut draft = own.clone();
            draft.process_template_id = process.into();
            let snap = app.save_profile(draft, SaveScope::Project, None, None);
            let now = snap.unwrap().profile.unwrap();
            assert_eq!((now.id, &*now.process_template_id), (own.id.clone(), saved));
        }
    }

    #[tokio::test]
    async fn a_save_for_the_process_before_a_move_is_refused() {
        let mem = Mem::default();
        let (app, _) = two_processes(&mem);
        move_to(&app, "t2", "Second");
        app.refresh().await.unwrap();
        let before = mem.profiles.borrow().clone();
        let save = |process: &str, scope| {
            let target = SaveFor {
                id: None,
                process: Some(process.into()),
            };
            app.save_profile(profile(), scope, None, Some(target))
        };
        for scope in [SaveScope::Process, SaveScope::Project] {
            let refused = save("t1", scope).unwrap_err();
            let moved = "a moved to another process in Azure DevOps.";
            assert_eq!(refused.moved.as_deref(), Some(moved));
            assert_eq!(*mem.profiles.borrow(), before);
        }
        // The page did not know the process yet.
        save("", SaveScope::Process).unwrap();
        save("t2", SaveScope::Process).unwrap();
    }

    #[tokio::test]
    async fn a_moved_project_whose_process_has_no_profile() {
        for fallback in [false, true] {
            let mem = Mem::default();
            let (app, [first, _]) = two_processes(&mem);
            if fallback {
                let mut settings = app.load_state().settings.unwrap();
                settings.default_profile_id = Some(first);
                let token = String::new();
                app.save_settings(SettingsForm { settings, token }).unwrap();
            }
            move_to(&app, "t3", "Third");
            let told = "a moved to the Third process in Azure DevOps.";
            match app.refresh().await {
                Ok(r) => {
                    assert!(fallback);
                    let rest = "That process has no profile yet, so a uses the collection default.";
                    assert_eq!(r.notice.unwrap(), format!("{told} {rest}"));
                }
                Err(e) => {
                    assert!(!fallback);
                    assert_eq!(e.code, ErrorCode::NoProfile);
                    assert!(e.message.starts_with(told), "{}", e.message);
                    assert!(app.load_state().data.is_none());
                    // Moved on to a process with a profile: found by the next refresh.
                    move_to(&app, "t2", "Second");
                    assert_eq!(app.refresh().await.unwrap().moved, Some(true));
                }
            }
        }
    }

    #[tokio::test]
    async fn a_move_is_told_by_the_first_refresh_that_loads_the_items() {
        let mem = Mem::default();
        let (app, [_, second]) = two_processes(&mem);
        move_to(&app, "t2", "Second");
        *app.source.unfit.lock().unwrap() = Some((second.clone(), ErrorCode::Server));
        let told = "a moved to the Second process in Azure DevOps.";
        let e = app.refresh().await.unwrap_err();
        assert!(e.message.starts_with(told), "{}", e.message);
        assert_eq!(app.load_state().profile.unwrap().id, second);
        assert!(app.refresh().await.is_err());
        *app.source.unfit.lock().unwrap() = None;
        let r = app.refresh().await.unwrap();
        assert!(r.notice.unwrap().starts_with(told));
        assert_eq!(r.moved, Some(true));
        assert_eq!(app.refresh().await.unwrap().moved, None);

        // Found when the profile dialog asked for the name of the process.
        let mem = Mem::default();
        let (app, _) = two_processes(&mem);
        move_to(&app, "t2", "Second");
        app.learn_project().await.unwrap();
        assert_eq!(app.refresh().await.unwrap().moved, Some(true));
    }

    #[tokio::test]
    async fn a_process_that_is_not_told_changes_nothing() {
        let mem = Mem::default();
        let (app, [first, _]) = two_processes(&mem);
        app.refresh().await.unwrap();
        let before = app.load_state();
        // As with the XML model, or when the server refuses only this.
        move_to(&app, "", "First");
        let r = app.refresh().await.unwrap();
        assert_eq!((r.moved, r.notice), (None, None));
        move_to(&app, "t2", "Second");
        *app.source.process_error.lock().unwrap() = Some(ErrorCode::Auth);
        assert_eq!(app.refresh().await.unwrap().moved, None);
        assert_eq!(app.load_state().settings, before.settings);

        // Not there, or a refused Windows account: met once, and the items stay.
        let fetched = || app.source.fetched_with.lock().unwrap().len();
        assert_eq!(fetched(), 3);
        app.source.down.store(true, Ordering::SeqCst);
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::Network);
        app.source.down.store(false, Ordering::SeqCst);
        let mut settings = before.settings.clone().unwrap();
        settings.connection.auth = AuthKind::Windows;
        SettingsStore::save(&app.files, &settings).unwrap();
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::Auth);
        assert_eq!(fetched(), 3);
        let now = app.load_state();
        assert!(now.data.is_some());
        assert_eq!(
            (now.settings, now.profile.unwrap().id),
            (Some(settings), first)
        );
    }

    #[test]
    fn project_settings_are_saved_without_the_profile() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(three_projects()).unwrap();
        let snap = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        let before = mem.profiles.borrow().clone();
        let mut settings = snap.settings.unwrap();
        settings.projects[0].overlay.area_path = "Atlas\\Team".into();
        let token = String::new();
        let snap = app.save_settings(SettingsForm { settings, token }).unwrap();
        let project = snap.settings.unwrap().active().unwrap().clone();
        assert_eq!(project.overlay.area_path, "Atlas\\Team");
        assert_eq!(project.profile_id, None);

        // To hide a type is the later answer, in both ways to save.
        let mut settings = app.load_state().settings.unwrap();
        settings.projects[0].shown_types = ["A", "B", "C"].map(String::from).into();
        let hides = |types: &[&str]| ProjectOverlay {
            hidden_types: types.iter().map(|t| t.to_string()).collect(),
            ..ProjectOverlay::default()
        };
        settings.projects[0].overlay = hides(&["A"]);
        let token = String::new();
        app.save_settings(SettingsForm { settings, token }).unwrap();
        let shown = || {
            app.load_state().settings.unwrap().projects[0]
                .shown_types
                .clone()
        };
        assert_eq!(shown(), ["B", "C"]);
        app.save_profile(
            profile(),
            SaveScope::Process,
            Some(hides(&["A", "B"])),
            None,
        )
        .unwrap();
        assert_eq!(shown(), ["C"]);
        assert_eq!(snap.profile_role, Some(ProfileRole::Process));
        assert_eq!(*mem.profiles.borrow(), before);
        assert!(mem.previous.borrow().is_empty());
    }

    #[tokio::test]
    async fn a_failed_lookup_is_not_repeated_by_refresh_in_the_session() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form("secret")).unwrap();
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        let lookups = || app.source.lookups.load(std::sync::atomic::Ordering::SeqCst);
        app.refresh().await.unwrap();
        app.refresh().await.unwrap();
        app.refresh().await.unwrap();
        assert_eq!(lookups(), 1);
        app.detect_profile().await.unwrap();
        assert_eq!(lookups(), 2);
        app.refresh().await.unwrap();
        assert_eq!(lookups(), 2);
    }

    #[tokio::test]
    async fn a_lookup_that_did_not_reach_the_server_is_retried_by_the_next_refresh() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("DefaultCollection", "Learnt", "secret"))
            .unwrap();
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        let lookups = || app.source.lookups.load(std::sync::atomic::Ordering::SeqCst);
        app.source
            .down
            .store(true, std::sync::atomic::Ordering::SeqCst);
        app.refresh().await.unwrap();
        app.refresh().await.unwrap();
        assert_eq!(lookups(), 2);
        app.source
            .down
            .store(false, std::sync::atomic::Ordering::SeqCst);
        app.refresh().await.unwrap();
        let s = app.load_state().settings.unwrap();
        assert_eq!(s.active().unwrap().process_template_id, "t9");
        app.refresh().await.unwrap();
        assert_eq!(lookups(), 3);
    }

    #[tokio::test]
    async fn a_project_name_is_matched_in_any_case_beyond_ascii() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("DefaultCollection", "ÉTOILE", "secret"))
            .unwrap();
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        app.refresh().await.unwrap();
        let s = app.load_state().settings.unwrap();
        assert_eq!(
            s.active().unwrap().id,
            "0b9e3b5c-1111-4a5b-9c2d-000000000003"
        );
    }

    #[tokio::test]
    async fn a_lookup_that_learns_the_guid_but_not_the_process_is_not_repeated_by_refresh() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("DefaultCollection", "Partial", "secret"))
            .unwrap();
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        let lookups = || app.source.lookups.load(std::sync::atomic::Ordering::SeqCst);
        app.refresh().await.unwrap();
        let s = app.load_state().settings.unwrap();
        assert_eq!(
            s.active().unwrap().id,
            "0b9e3b5c-1111-4a5b-9c2d-000000000002"
        );
        assert!(s.active().unwrap().process_template_id.is_empty());
        app.refresh().await.unwrap();
        app.refresh().await.unwrap();
        assert_eq!(lookups(), 1);
    }

    #[tokio::test]
    async fn a_migrated_project_makes_its_collection_default_its_process_default() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("DefaultCollection", "Learnt", "secret"))
            .unwrap();
        let legacy = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap();
        for p in &mut mem.settings.borrow_mut().as_mut().unwrap().projects {
            p.profile_id = None;
        }
        let legacy = [("Learnt".to_string(), legacy.id)];
        let app = super::tests::app(&mem).with_migrated_projects(&legacy);
        assert_eq!(
            app.load_state().profile_source,
            Some(ProfileSource::CollectionDefault)
        );
        app.refresh().await.unwrap();
        let snap = app.load_state();
        let s = snap.settings.unwrap();
        assert!(!is_provisional_id(&s.active().unwrap().id));
        assert_eq!(s.process_defaults.get("t9"), Some(&legacy[0].1));
        assert_eq!(snap.profile_source, Some(ProfileSource::ProcessDefault));
        assert_eq!(snap.profile.unwrap().process_template_id, "t9");
    }

    #[tokio::test]
    async fn a_migrated_project_whose_first_lookup_failed_is_recognised_at_a_later_launch() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("DefaultCollection", "Learnt", "secret"))
            .unwrap();
        let id = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap()
            .id;
        for p in &mut mem.settings.borrow_mut().as_mut().unwrap().projects {
            p.profile_id = None;
        }
        let legacy = [("learnt".to_string(), id.clone())];
        let app = super::tests::app(&mem).with_migrated_projects(&legacy);
        app.source
            .down
            .store(true, std::sync::atomic::Ordering::SeqCst);
        app.refresh().await.unwrap();
        assert!(is_provisional_id(
            &app.load_state().settings.unwrap().active().unwrap().id
        ));
        let other = [
            ("Other".to_string(), id.clone()),
            ("Learnt".to_string(), "other".to_string()),
        ];
        let app = super::tests::app(&mem).with_migrated_projects(&other);
        assert!(app.migrated().is_empty());
        let app = super::tests::app(&mem).with_migrated_projects(&legacy);
        app.refresh().await.unwrap();
        let snap = app.load_state();
        assert_eq!(snap.settings.unwrap().process_defaults.get("t9"), Some(&id));
        assert_eq!(snap.profile_source, Some(ProfileSource::ProcessDefault));
    }

    #[tokio::test]
    async fn a_new_project_does_not_make_the_migrated_collection_default_its_process_default() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form("secret")).unwrap();
        let legacy = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap();
        for p in &mut mem.settings.borrow_mut().as_mut().unwrap().projects {
            p.profile_id = None;
        }
        let legacy = [("Demo".to_string(), legacy.id)];
        let app = super::tests::app(&mem).with_migrated_projects(&legacy);
        let mut f = form_for("DefaultCollection", "Learnt", "");
        let mut s = app.load_state().settings.unwrap();
        s.projects.insert(0, f.settings.projects.remove(0));
        s.active_project = None;
        f.settings = s;
        app.save_settings(f).unwrap();
        let snap = app.learn_project().await.unwrap();
        let s = snap.settings.unwrap();
        assert_eq!(s.active().unwrap().process_template_id, "t9");
        assert!(s.process_defaults.is_empty());
        assert!(mem.profiles.borrow()[&legacy[0].1]
            .process_template_id
            .is_empty());
    }

    #[test]
    fn only_an_unused_profile_is_deleted() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(three_projects()).unwrap();
        let shared = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap();
        let fork = app
            .save_profile(profile(), SaveScope::Project, None, Some("b".into()))
            .unwrap()
            .settings
            .unwrap()
            .projects[1]
            .profile_id
            .clone()
            .unwrap();
        let mut f = three_projects();
        f.settings = app.load_state().settings.unwrap();
        f.token = String::new();
        let pinned = f.settings.clone();
        f.settings.projects[1].profile_id = None;
        app.save_settings(f).unwrap();
        let refused = |id: &str| app.delete_profile(id).unwrap_err().code;
        assert_eq!(refused(&shared.id), ErrorCode::InvalidInput);
        assert_eq!(refused("missing"), ErrorCode::NotFound);
        app.save_settings(SettingsForm {
            settings: pinned,
            token: String::new(),
        })
        .unwrap();
        assert_eq!(refused(&fork), ErrorCode::InvalidInput);
        let mut f = three_projects();
        f.settings = app.load_state().settings.unwrap();
        f.token = String::new();
        f.settings.projects[1].profile_id = None;
        app.save_settings(f).unwrap();
        let snap = app.delete_profile(&fork).unwrap();
        assert_eq!(snap.profiles.len(), 1);
        assert!(!mem.profiles.borrow().contains_key(&fork));
    }

    #[tokio::test]
    async fn a_new_collection_default_drops_the_caches_drawn_with_the_old_one() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(three_projects()).unwrap();
        let first = app
            .save_profile(profile(), SaveScope::Process, None, None)
            .unwrap()
            .profile
            .unwrap();
        let s = app
            .save_profile(profile(), SaveScope::Project, None, Some("c".into()))
            .unwrap()
            .settings
            .unwrap();
        let other_id = s.projects[2].profile_id.clone().unwrap();
        let mut form = three_projects();
        form.settings = app.load_state().settings.unwrap();
        form.token = String::new();
        form.settings.projects[2].profile_id = None;
        form.settings.process_defaults.clear();
        form.settings.projects[0].profile_id = Some(first.id.clone());
        form.settings.default_profile_id = Some(first.id.clone());
        app.save_settings(form.clone()).unwrap();
        app.refresh().await.unwrap();
        assert!(mem.cache.borrow().contains_key("a"));
        form.settings.active_project = Some("c".into());
        app.save_settings(form.clone()).unwrap();
        app.refresh().await.unwrap();
        form.settings.default_profile_id = Some(other_id.clone());
        let snap = app.save_settings(form).unwrap();
        assert_ne!(first.id, other_id);
        assert_eq!(snap.profile.unwrap().id, other_id);
        assert!(snap.data.is_none());
        assert!(mem.cache.borrow().contains_key("a"));
    }

    #[tokio::test]
    async fn a_token_saved_by_0_3_is_moved_when_first_needed() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form("")).unwrap();
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        let legacy = "https://tfs.example.com/tfs";
        mem.settings
            .borrow_mut()
            .as_mut()
            .unwrap()
            .legacy_keyring_account = Some(legacy.into());
        mem.secrets
            .borrow_mut()
            .insert(legacy.into(), "secret".into());
        let keys = || {
            mem.secrets
                .borrow()
                .keys()
                .cloned()
                .collect::<Vec<String>>()
        };
        assert!(app.load_state().has_token);
        assert_eq!(keys(), vec![legacy.to_string()]);
        app.refresh().await.unwrap();
        assert_eq!(keys(), vec![format!("{legacy}/DefaultCollection")]);
        assert_eq!(
            app.load_state().settings.unwrap().legacy_keyring_account,
            None
        );
        assert!(
            !app.save_settings(form_for("Other", "Demo", ""))
                .unwrap()
                .has_token
        );
    }

    #[test]
    fn item_url_encodes_collection_and_project() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("My Coll", "Atlas & Co", ""))
            .unwrap();
        assert_eq!(
            app.item_url(7).unwrap(),
            "https://tfs.example.com/tfs/My%20Coll/Atlas%20%26%20Co/_workitems/edit/7"
        );
    }

    #[test]
    fn whitespace_token_is_not_stored_and_keeps_the_saved_one() {
        let mem = Mem::default();
        let app = app(&mem);
        assert!(!app.save_settings(form("   ")).unwrap().has_token);
        assert!(mem.secrets.borrow().is_empty());
        app.save_settings(form(" secret ")).unwrap();
        assert!(app.save_settings(form(" \t")).unwrap().has_token);
        assert_eq!(
            mem.secrets.borrow().values().collect::<Vec<_>>(),
            vec!["secret"]
        );
    }

    #[test]
    fn clear_token_removes_it_and_bad_input_is_refused() {
        let mem = Mem::default();
        let app = app(&mem);
        assert!(app.save_settings(form("secret")).unwrap().has_token);
        assert!(!app.clear_token().unwrap().has_token);
        let mut bad = form("");
        bad.settings.connection.server_url = "http://tfs.example.com".into();
        assert_eq!(
            app.save_settings(bad).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        let mut old = profile();
        old.format = PROFILE_FORMAT + 1;
        assert_eq!(
            app.save_profile(old, SaveScope::Process, None, None)
                .unwrap_err()
                .code,
            ErrorCode::InvalidInput
        );
    }

    const DAY: &str = "2026-01-05T00:00:00Z";

    fn day(instant: &str) -> crate::domain::history::HistorySnapshot {
        serde_json::from_value(serde_json::json!({
            "instant": instant, "past": true, "items": [], "predecessors": [], "dependencies": [],
        }))
        .unwrap()
    }

    fn one_day() -> HistoryRequest {
        HistoryRequest {
            instants: vec![DAY.into()],
            iteration: None,
        }
    }

    async fn with_data(mem: &Mem) -> TestApp<'_> {
        let app = app(mem);
        app.save_settings(three_projects()).unwrap();
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        app.refresh().await.unwrap();
        app.history(one_day()).await.unwrap();
        let mut cache = mem.cache.borrow_mut();
        assert_eq!(cache["a"].history.entries.len(), 1);
        let other = Cache {
            project: "b".into(),
            ..cache["a"].clone()
        };
        cache.insert("b".into(), other);
        drop(cache);
        app.park_history("scope".into(), mem.cache.borrow()["a"].history.clone());
        app.failed_lookups().insert("lookup".into());
        app
    }

    fn unchanged_form(app: &TestApp<'_>, token: &str) -> SettingsForm {
        SettingsForm {
            settings: app.load_state().settings.unwrap(),
            token: token.into(),
        }
    }

    fn cached(mem: &Mem) -> usize {
        let cache = mem.cache.borrow();
        cache.keys().filter(|id| *id != SIGN_IN_ID).count()
    }

    fn holds_nothing(app: &TestApp<'_>, mem: &Mem) -> bool {
        cached(mem) == 0 && app.parked_history().is_empty() && app.failed_lookups().is_empty()
    }

    #[tokio::test]
    async fn a_sign_in_change_clears_every_project_and_other_saves_clear_nothing() {
        type Change = fn(&TestApp<'_>) -> AppSnapshot;
        let changes: [Change; 3] = [
            |app| app.save_settings(unchanged_form(app, "secret")).unwrap(),
            |app| app.clear_token().unwrap(),
            |app| {
                let mut form = unchanged_form(app, "");
                form.settings.connection.auth = AuthKind::Windows;
                app.save_settings(form).unwrap()
            },
        ];
        for change in changes {
            let mem = Mem::default();
            let app = with_data(&mem).await;
            let mut form = unchanged_form(&app, " ");
            form.settings.theme = Theme::Dark;
            assert!(app.save_settings(form).unwrap().data.is_some());
            assert_eq!(cached(&mem), 2);
            assert_eq!(app.parked_history().len(), 1);
            app.failed_lookups().insert("lookup".into());
            assert!(change(&app).data.is_none());
            assert!(holds_nothing(&app, &mem));
        }
    }

    fn mark(read_at: &str) -> ReadMark {
        serde_json::from_value(serde_json::json!({
            "format": 1, "read_at": read_at, "as_of": read_at, "rules": "a1",
            "forecast": { "outcome": { "kind": "done" }, "measure": "b2" },
            "items": [], "sprints": [],
        }))
        .unwrap()
    }

    #[tokio::test]
    async fn a_reading_is_kept_per_team_and_only_beside_the_cache_it_was_made_from() {
        let mem = Mem::default();
        let app = with_data(&mem).await;
        let at = app.load_state().fetched_at.unwrap();
        let (one, two) = (mark("2026-12-21T09:10:00Z"), mark("2026-12-22T09:10:00Z"));
        assert!(app.read_mark("a", "").is_none(), "first visit");
        app.save_mark("a", "", at, one.clone()).unwrap();
        assert_eq!(app.read_mark("a", " "), Some(one.clone()));

        for (id, team, fetched) in [
            ("b", "", at),
            ("a", "Team A", at),
            ("../a", "", at),
            ("a", "", at + 1),
        ] {
            let e = app.save_mark(id, team, fetched, two.clone()).unwrap_err();
            assert_eq!(e.code, ErrorCode::InvalidInput, "{id} {team} {fetched}");
        }
        assert!(app.read_mark("b", "").is_none() && app.read_mark("a", "Team A").is_none());
        let broken = ReadMark {
            rules: "Some One".into(),
            ..two.clone()
        };
        assert!(app.save_mark("a", "", at, broken).is_err());
        assert_eq!(app.read_mark("a", ""), Some(one.clone()));

        let mut team = unchanged_form(&app, "");
        team.settings.projects[0].team = "Team A".into();
        app.save_settings(team).unwrap();
        assert!(app.read_mark("a", "Team A").is_none());
        let no_data = app.save_mark("a", "Team A", at, two.clone());
        assert!(no_data.is_err(), "the cache of the other team is gone");
        let at = app.refresh().await.unwrap().fetched_at;
        app.save_mark("a", "Team A", at, two.clone()).unwrap();
        let mut whole = unchanged_form(&app, "");
        whole.settings.projects[0].team = String::new();
        app.save_settings(whole).unwrap();
        assert_eq!(app.read_mark("a", ""), Some(one), "kept over a team switch");

        let mut without = unchanged_form(&app, "");
        without.settings.projects.remove(0);
        without.settings.active_project = Some("b".into());
        app.save_settings(without).unwrap();
        assert!(mem.marks.borrow().is_empty(), "removed with its project");
    }

    #[tokio::test]
    async fn a_sign_in_change_here_or_in_another_process_deletes_every_reading() {
        for elsewhere in [false, true] {
            let mem = Mem::default();
            let app = with_data(&mem).await;
            let at = app.load_state().fetched_at.unwrap();
            app.save_mark("a", "", at, mark("2026-12-21T09:10:00Z"))
                .unwrap();
            if elsewhere {
                let connection = app.settings().unwrap().connection;
                super::tests::app(&mem)
                    .store_token(&connection, &Secret::new("secret"))
                    .unwrap();
            } else {
                app.save_settings(unchanged_form(&app, "secret")).unwrap();
            }
            assert!(mem.marks.borrow().is_empty());
            assert!(app.read_mark("a", "").is_none());
            // The page can still show the data of the earlier account.
            let late = app.save_mark("a", "", at, mark("2026-12-22T09:10:00Z"));
            assert!(late.is_err() && mem.marks.borrow().is_empty());
        }
    }

    #[tokio::test]
    async fn a_read_in_progress_when_the_sign_in_changes_is_not_kept() {
        for (history, elsewhere) in [(false, false), (true, false), (false, true), (true, true)] {
            let mem = Mem::default();
            let app = with_data(&mem).await;
            let cli = super::tests::app(&mem);
            mem.cache
                .borrow_mut()
                .get_mut("a")
                .unwrap()
                .history
                .entries
                .clear();
            app.source.slow.store(true, Ordering::SeqCst);
            let read = async {
                if history {
                    app.history(one_day()).await.map(|_| ())
                } else {
                    app.refresh().await.map(|_| ())
                }
            };
            let change = async {
                if elsewhere {
                    let connection = app.settings().unwrap().connection;
                    cli.store_token(&connection, &Secret::new("secret"))
                        .unwrap();
                    return app.load_state();
                }
                app.save_settings(unchanged_form(&app, "secret")).unwrap()
            };
            let (read, snap) = tokio::join!(read, change);
            assert!(read.unwrap_err().message.contains("changed during"));
            assert!(snap.data.is_none());
            assert!(holds_nothing(&app, &mem));
            app.refresh().await.unwrap();
            assert!(app.load_state().data.is_some());
        }
    }

    #[tokio::test]
    async fn a_failed_sign_in_change_never_leaves_the_new_token_with_the_old_data() {
        let mem = Mem::default();
        let app = with_data(&mem).await;
        let stored = || mem.secrets.borrow().values().cloned().collect::<Vec<_>>();
        mem.cache_stuck.set(true);
        let form = unchanged_form(&app, "secret-2");
        assert_eq!(
            app.save_settings(form.clone()).unwrap_err().message,
            "cache"
        );
        assert_eq!(stored(), ["secret"]);
        assert_eq!(app.clear_token().unwrap_err().message, "cache");
        assert!(stored().is_empty());
        assert!(app.save_settings(form.clone()).is_err() && stored().is_empty());
        mem.cache_stuck.set(false);
        mem.keyring_down.set(true);
        assert_eq!(app.save_settings(form).unwrap_err().message, "keyring");
        assert!(stored().is_empty() && holds_nothing(&app, &mem));
    }

    #[tokio::test]
    async fn a_token_forgotten_by_another_process_is_noticed_at_the_next_request() {
        let mem = Mem::default();
        let app = with_data(&mem).await;
        let connection = app.settings().unwrap().connection;
        assert!(super::tests::app(&mem).forget_token(&connection).unwrap());
        assert!(app.load_state().data.is_none());
        assert!(!app.parked_history().is_empty());
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::NoToken);
        assert!(holds_nothing(&app, &mem));
        assert!(!super::tests::app(&mem).forget_token(&connection).unwrap());
    }

    #[derive(Default)]
    struct EntraFake {
        sign_ins: Mutex<usize>,
        refused: std::sync::atomic::AtomicBool,
        seen: Mutex<Vec<String>>,
    }
    struct Renewed(bool);
    impl Authenticator for Renewed {
        fn begin(&self, _: &str) -> Result<Box<dyn AuthExchange>, AppError> {
            unreachable!()
        }
        fn renew<'a>(
            &'a self,
            _: Option<&'a Secret>,
        ) -> crate::services::ports::BoxFuture<'a, Result<bool, AppError>> {
            let refused = self.0;
            Box::pin(async move {
                if refused {
                    Err(AppError::new(ErrorCode::NoToken, "Sign in again."))
                } else {
                    Ok(true)
                }
            })
        }
        fn new_refresh_token(&self) -> Option<Secret> {
            Some(Secret::new("synthetic-refresh-2"))
        }
    }
    impl AuthFactory for EntraFake {
        fn authenticator(
            &self,
            connection: &Connection,
            token: Option<Secret>,
        ) -> Result<Box<dyn Authenticator>, AppError> {
            assert_eq!(connection.auth, AuthKind::Entra);
            self.seen
                .lock()
                .unwrap()
                .push(token.unwrap().expose().to_string());
            let refused = self.refused.load(std::sync::atomic::Ordering::SeqCst);
            Ok(Box::new(Renewed(refused)))
        }
        async fn sign_in(&self, _: &Connection, start: bool) -> Result<Secret, AppError> {
            let mut n = self.sign_ins.lock().unwrap();
            if *n == 0 && !start {
                return Err(AppError::new(
                    ErrorCode::NoToken,
                    "Sign in with Microsoft to continue.",
                ));
            }
            *n += 1;
            if *n == 1 {
                Err(AppError::new(
                    ErrorCode::NoToken,
                    "Open https://login.example.test/device and enter the code ABCD1234.",
                ))
            } else {
                Ok(Secret::new("synthetic-refresh-1"))
            }
        }
        async fn browser_sign_in<O>(&self, _: &Connection, _: O) -> Result<Secret, AppError>
        where
            O: FnOnce(&str) -> Result<(), AppError> + Send,
        {
            Ok(Secret::new("synthetic-refresh-4"))
        }
    }

    #[tokio::test]
    async fn entra_signs_in_step_by_step_and_keeps_only_the_refresh_token() {
        let mem = Mem::default();
        let app: AppService<FakeSource, EntraFake, Fake<'_>, Fake<'_>> = AppService::new(
            FakeSource::default(),
            EntraFake::default(),
            Fake(&mem),
            Fake(&mem),
        );
        let mut entra = form_for("example-org", "Demo", "");
        entra.settings.connection.server_url = "https://dev.azure.com".into();
        entra.settings.connection.auth = AuthKind::Entra;
        let connection = entra.settings.connection.clone();
        let key = connection.entra_token_key();
        let snap = app.save_settings(entra).unwrap();
        assert!(!snap.has_token);
        app.save_profile(profile(), SaveScope::Process, None, None)
            .unwrap();
        let err = app.refresh().await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        assert!(err.message.contains("Sign in with Microsoft"));
        assert_eq!(*app.auth.sign_ins.lock().unwrap(), 0);
        let err = app.refresh_with(true).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        assert!(err.message.contains("ABCD1234"));
        assert!(mem.secrets.borrow().is_empty());
        let id = app.load_state().settings.unwrap().active_project.unwrap();
        let old = Cache::default();
        CacheStore::save(&Fake(&mem), &id, &old).unwrap();
        let mut target = app.settings().unwrap();
        target.active_project = Some(id.clone());
        let target = target.target(target.active().unwrap());
        let mut history = HistoryCache::default();
        history.insert(None, day(DAY));
        let old = Cache {
            server_url: target.connection.server_url.clone(),
            collection: target.connection.collection.clone(),
            project: target.project.clone(),
            history,
            sign_in: sign_in_marker(&Fake(&mem)),
            ..old
        };
        CacheStore::save(&Fake(&mem), &id, &old).unwrap();
        let request = HistoryRequest {
            instants: vec![DAY.into(), "2026-01-06T00:00:00Z".into()],
            iteration: None,
        };
        app.history(request).await.unwrap();
        assert_eq!(
            *app.source.asked.lock().unwrap(),
            2,
            "no earlier day is reused"
        );
        assert_eq!(cached(&mem), 0);
        CacheStore::save(&Fake(&mem), &id, &old).unwrap();
        app.list_projects().await.unwrap();
        assert_eq!(cached(&mem), 1, "a silent renewal clears nothing");
        app.entra_browser_sign_in(|_| Ok(())).await.unwrap();
        assert_eq!(cached(&mem), 0);
        app.auth.seen.lock().unwrap().truncate(1);
        app.list_projects().await.unwrap();
        app.auth.seen.lock().unwrap().truncate(1);
        assert_eq!(*app.auth.seen.lock().unwrap(), ["synthetic-refresh-1"]);
        assert_eq!(
            mem.secrets.borrow().get(&key).map(String::as_str),
            Some("synthetic-refresh-2")
        );
        assert!(!mem.secrets.borrow().contains_key(&connection.token_key()));
        assert!(app.load_state().has_token);
        app.auth
            .refused
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            app.list_projects().await.unwrap_err().code,
            ErrorCode::NoToken
        );
        assert!(mem.secrets.borrow().get(&key).is_none());
        assert!(!app.load_state().has_token);
        mem.secrets
            .borrow_mut()
            .insert(key.clone(), "synthetic-refresh-3".into());
        app.clear_token().unwrap();
        assert!(mem.secrets.borrow().is_empty());
    }

    #[derive(Clone, Copy)]
    enum Answer {
        Renewed,
        Refused,
        // The access token was already replaced, so Microsoft is not asked.
        AlreadyReplaced,
    }
    // For parallel calls: how many turns each answer takes.
    type Script = Arc<Mutex<std::collections::VecDeque<(usize, Answer)>>>;
    struct Rotating {
        renewals: Arc<std::sync::atomic::AtomicUsize>,
        refuse: Arc<AtomicBool>,
        script: Script,
    }
    impl Authenticator for Rotating {
        fn begin(&self, _: &str) -> Result<Box<dyn AuthExchange>, AppError> {
            unreachable!()
        }
        fn renew<'a>(&'a self, _: Option<&'a Secret>) -> BoxFuture<'a, Result<bool, AppError>> {
            let next = self.script.lock().unwrap().pop_front();
            let (turns, answer) = next.unwrap_or(if self.refuse.load(Ordering::SeqCst) {
                (0, Answer::Refused)
            } else {
                (0, Answer::Renewed)
            });
            Box::pin(async move {
                for _ in 0..turns {
                    tokio::task::yield_now().await;
                }
                match answer {
                    Answer::Refused => {
                        return Err(AppError::new(ErrorCode::NoToken, "Sign in again."));
                    }
                    Answer::Renewed => {
                        self.renewals.fetch_add(1, Ordering::SeqCst);
                    }
                    Answer::AlreadyReplaced => {}
                }
                Ok(true)
            })
        }
        fn new_refresh_token(&self) -> Option<Secret> {
            let n = self.renewals.load(Ordering::SeqCst);
            (n > 0).then(|| Secret::new(format!("synthetic-refresh-r{n}")))
        }
    }
    #[derive(Default)]
    struct RotatingFactory {
        renewals: Arc<std::sync::atomic::AtomicUsize>,
        refuse: Arc<AtomicBool>,
        script: Script,
        signed_out: Mutex<usize>,
    }
    impl AuthFactory for RotatingFactory {
        fn authenticator(
            &self,
            _: &Connection,
            _: Option<Secret>,
        ) -> Result<Box<dyn Authenticator>, AppError> {
            self.renewals.store(0, Ordering::SeqCst);
            Ok(Box::new(Rotating {
                renewals: self.renewals.clone(),
                refuse: self.refuse.clone(),
                script: self.script.clone(),
            }))
        }
        fn sign_out(&self, _: &Connection) {
            *self.signed_out.lock().unwrap() += 1;
        }
    }

    #[tokio::test]
    async fn every_entra_renewal_keeps_the_rotated_token_and_drops_a_refused_one() {
        let mem = Mem::default();
        let app: AppService<FakeSource, RotatingFactory, Fake<'_>, Fake<'_>> = AppService::new(
            FakeSource::default(),
            RotatingFactory::default(),
            Fake(&mem),
            Fake(&mem),
        );
        let mut entra = form_for("example-org", "Demo", "");
        entra.settings.connection.server_url = "https://dev.azure.com".into();
        entra.settings.connection.auth = AuthKind::Entra;
        app.save_settings(entra).unwrap();
        let settings = app.settings().unwrap();
        let key = settings.connection.entra_token_key();
        let stored = |mem: &Mem| mem.secrets.borrow().get(&key).cloned();
        mem.secrets
            .borrow_mut()
            .insert(key.clone(), "synthetic-refresh-0".into());
        let handle = app
            .authenticator(&settings, app.current_sign_in())
            .await
            .unwrap();
        let refused = Secret::new("Bearer synthetic-access-old");
        handle.renew(Some(&refused)).await.unwrap();
        handle.renew(None).await.unwrap();
        drop(handle);
        assert_eq!(stored(&mem).as_deref(), Some("synthetic-refresh-r3"));
        let handle = app
            .authenticator(&settings, app.current_sign_in())
            .await
            .unwrap();
        app.auth.refuse.store(true, Ordering::SeqCst);
        let err = handle.renew(Some(&refused)).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        drop(handle);
        assert_eq!(stored(&mem), None);
        app.auth.refuse.store(false, Ordering::SeqCst);
        mem.secrets
            .borrow_mut()
            .insert(key.clone(), "synthetic-refresh-0".into());
        let handle = app
            .authenticator(&settings, app.current_sign_in())
            .await
            .unwrap();
        app.clear_token().unwrap();
        handle.renew(None).await.unwrap();
        drop(handle);
        assert_eq!(stored(&mem), None);
        assert_eq!(*app.auth.signed_out.lock().unwrap(), 1);
    }

    #[tokio::test]
    async fn a_held_entra_sign_in_follows_the_rotation_and_never_decides_over_the_saved_one() {
        let mem = Mem::default();
        let app: AppService<FakeSource, RotatingFactory, Fake<'_>, Fake<'_>> = AppService::new(
            FakeSource::default(),
            RotatingFactory::default(),
            Fake(&mem),
            Fake(&mem),
        )
        .holding_sign_in(true);
        let mut entra = form_for("example-org", "Demo", "");
        entra.settings.connection.server_url = "https://dev.azure.com".into();
        entra.settings.connection.auth = AuthKind::Entra;
        app.save_settings(entra).unwrap();
        let settings = app.settings().unwrap();
        let key = settings.connection.entra_token_key();
        let stored = || mem.secrets.borrow().get(&key).cloned();
        let save = |token: &str| mem.secrets.borrow_mut().insert(key.clone(), token.into());
        let held = || {
            app.saved_secret(&key)
                .map(|t| t.unwrap().expose().to_string())
        };
        save("synthetic-refresh-0");
        mem.reads.set(0);
        assert!(app.load_state().has_token);
        for _ in 0..3 {
            app.list_projects().await.unwrap();
        }
        assert_eq!(mem.reads.get(), 1);
        assert_eq!(stored().as_deref(), Some("synthetic-refresh-0"));
        assert_eq!(held().unwrap(), "synthetic-refresh-r1");

        app.held.hold_saved(
            &key,
            app.current_sign_in(),
            &Secret::new("synthetic-refresh-0"),
        );
        app.held.age(5 * 60 * 60);
        app.list_projects().await.unwrap();
        assert_eq!(mem.reads.get(), 3, "one to compare, one inside the save");
        assert_eq!(stored().as_deref(), Some("synthetic-refresh-r1"));

        app.held.hold_saved(
            &key,
            app.current_sign_in(),
            &Secret::new("synthetic-refresh-0"),
        );
        app.held.age(5 * 60 * 60);
        save("synthetic-refresh-elsewhere");
        app.list_projects().await.unwrap();
        assert_eq!(stored().as_deref(), Some("synthetic-refresh-elsewhere"));
        assert_eq!(held().unwrap(), "synthetic-refresh-elsewhere");

        save("synthetic-refresh-newer");
        app.auth.refuse.store(true, Ordering::SeqCst);
        app.list_projects().await.unwrap_err();
        assert_eq!(stored().as_deref(), Some("synthetic-refresh-newer"));
        mem.reads.set(0);
        for _ in 0..3 {
            app.list_projects().await.unwrap_err();
        }
        assert_eq!(mem.reads.get(), 0, "tried again without the keyring");
        app.auth.refuse.store(false, Ordering::SeqCst);
        app.ask_again();
        app.list_projects().await.unwrap();

        for renewed_first in [true, false] {
            let first = Secret::new("synthetic-refresh-0");
            save(first.expose());
            let sign_in = app.current_sign_in();
            app.held.hold_saved(&key, sign_in, &first);
            app.auth.refuse.store(false, Ordering::SeqCst);
            let start = || app.watched(&settings.connection, key.clone(), first.clone(), sign_in);
            let (a, b) = (start().unwrap(), start().unwrap());
            if renewed_first {
                a.renew(None).await.unwrap();
            }
            app.auth.refuse.store(true, Ordering::SeqCst);
            b.renew(None).await.unwrap_err();
            drop(b);
            drop(a);
            assert_eq!(stored().is_some(), renewed_first);
            if renewed_first {
                assert_eq!(held().unwrap(), "synthetic-refresh-r1");
            }
        }
    }

    type EntraApp<'a, K> = AppService<FakeSource, RotatingFactory, K, Fake<'a>>;

    fn entra_app<K: SecretStore + Sync>(mem: &Mem, secrets: K) -> (EntraApp<'_, K>, Connection) {
        let auth = RotatingFactory::default();
        let app = AppService::new(FakeSource::default(), auth, secrets, Fake(mem));
        let mut entra = form_for("example-org", "Demo", "");
        entra.settings.connection.server_url = "https://dev.azure.com".into();
        entra.settings.connection.auth = AuthKind::Entra;
        let connection = entra.settings.connection.clone();
        app.save_settings(entra).unwrap();
        mem.secrets
            .borrow_mut()
            .insert(connection.entra_token_key(), "synthetic-refresh-0".into());
        mem.writes.set(0);
        mem.reads.set(0);
        (app, connection)
    }

    fn entra_request<'a, K: SecretStore + Sync>(
        app: &'a EntraApp<'_, K>,
        connection: &Connection,
    ) -> AuthHandle<'a, K, impl CacheStore + 'a> {
        let first = Secret::new("synthetic-refresh-0");
        let key = connection.entra_token_key();
        app.watched(connection, key, first, app.current_sign_in())
            .unwrap()
    }

    fn entra_saved(mem: &Mem) -> Option<String> {
        mem.secrets.borrow().values().next().cloned()
    }

    #[tokio::test]
    async fn a_renewed_entra_token_is_saved_before_another_request_is_refused() {
        for (refused_first, refused_ends_first) in
            [(false, true), (false, false), (true, false), (true, true)]
        {
            let mem = Mem::default();
            let (app, connection) = entra_app(&mem, Fake(&mem));
            let a = entra_request(&app, &connection);
            let b = entra_request(&app, &connection);
            let refuse = |on| app.auth.refuse.store(on, Ordering::SeqCst);
            if refused_first {
                refuse(true);
                b.renew(None).await.unwrap_err();
                refuse(false);
                if refused_ends_first {
                    drop(b);
                    a.renew(None).await.unwrap();
                    drop(a);
                    assert_eq!(entra_saved(&mem), None, "it was still the refused token");
                    continue;
                }
                a.renew(None).await.unwrap();
            } else {
                a.renew(None).await.unwrap();
                refuse(true);
                b.renew(None).await.unwrap_err();
            }
            let renewed = Some("synthetic-refresh-r1");
            assert_eq!(entra_saved(&mem).as_deref(), renewed, "saved at once");
            if refused_ends_first {
                drop(b);
                drop(a);
            } else {
                drop(a);
                drop(b);
            }
            assert_eq!(entra_saved(&mem).as_deref(), renewed);
            assert_eq!(mem.writes.get(), 1);
        }
    }

    #[tokio::test]
    async fn a_refusal_in_a_parallel_call_of_one_request_keeps_the_renewed_token() {
        for (refused_after, renewed_after) in [(2, 1), (1, 2)] {
            for refused_again in [false, true] {
                let mem = Mem::default();
                let (app, connection) = entra_app(&mem, Fake(&mem));
                let a = entra_request(&app, &connection);
                let answers = [
                    (refused_after, Answer::Refused),
                    (renewed_after, Answer::Renewed),
                ];
                app.auth.script.lock().unwrap().extend(answers);
                let (refused, renewed) = tokio::join!(a.renew(None), a.renew(None));
                assert!(refused.is_err() && renewed.is_ok());
                if refused_again {
                    app.auth.refuse.store(true, Ordering::SeqCst);
                    a.renew(None).await.unwrap_err();
                }
                drop(a);
                let expected = (!refused_again).then_some("synthetic-refresh-r1");
                assert_eq!(entra_saved(&mem).as_deref(), expected);
            }
        }
    }

    #[tokio::test]
    async fn a_late_call_that_renews_nothing_does_not_clear_a_refusal() {
        let mem = Mem::default();
        let (app, connection) = entra_app(&mem, Fake(&mem));
        let a = entra_request(&app, &connection);
        a.renew(None).await.unwrap();
        a.renew(None).await.unwrap();
        assert_eq!(entra_saved(&mem).as_deref(), Some("synthetic-refresh-r2"));
        let answers = [(0, Answer::Refused), (0, Answer::AlreadyReplaced)];
        app.auth.script.lock().unwrap().extend(answers);
        a.renew(None).await.unwrap_err();
        assert!(a.renew(None).await.unwrap());
        drop(a);
        assert_eq!(entra_saved(&mem), None);
    }

    #[tokio::test]
    async fn a_refused_renewed_token_is_deleted_and_macos_saves_nothing_at_a_renewal() {
        let mem = Mem::default();
        let (app, connection) = entra_app(&mem, Fake(&mem));
        let a = entra_request(&app, &connection);
        a.renew(None).await.unwrap();
        app.auth.refuse.store(true, Ordering::SeqCst);
        a.renew(None).await.unwrap_err();
        drop(a);
        assert_eq!(entra_saved(&mem), None);

        let mem = Mem::default();
        let (app, connection) = entra_app(&mem, Fake(&mem));
        let app = app.holding_sign_in(true);
        let a = entra_request(&app, &connection);
        a.renew(None).await.unwrap();
        drop(a);
        assert_eq!((mem.reads.get(), mem.writes.get()), (0, 0));
    }

    #[tokio::test]
    async fn a_login_or_logout_during_the_request_wins_over_the_renewed_token() {
        for elsewhere in [false, true] {
            for login in [false, true] {
                let mem = Mem::default();
                let (app, connection) = entra_app(&mem, Fake(&mem));
                let cli = AppService::new(
                    FakeSource::default(),
                    RotatingFactory::default(),
                    Fake(&mem),
                    Fake(&mem),
                );
                let by = if elsewhere { &cli } else { &app };
                let a = entra_request(&app, &connection);
                if login {
                    let other = Secret::new("synthetic-refresh-other");
                    by.store_token(&connection, &other).unwrap();
                } else {
                    by.forget_token(&connection).unwrap();
                }
                a.renew(None).await.unwrap();
                drop(a);
                let expected = login.then_some("synthetic-refresh-other");
                assert_eq!(entra_saved(&mem).as_deref(), expected);
            }
        }
    }

    #[tokio::test]
    async fn a_refusal_shared_by_two_requests_deletes_the_entry_once_and_never_a_newer_one() {
        use crate::infra::auth::entra::identity::testing::{error_body, poll_once, FakeIdentity};
        use crate::infra::auth::entra::EntraAuthenticator;

        struct Identity(Arc<FakeIdentity>);
        impl AuthFactory for Identity {
            fn authenticator(
                &self,
                connection: &Connection,
                token: Option<Secret>,
            ) -> Result<Box<dyn Authenticator>, AppError> {
                let key = connection.entra_token_key();
                let auth = EntraAuthenticator::new(key, token.as_ref(), self.0.clone())?;
                Ok(Box::new(auth))
            }
        }
        struct CountsDeletes<'a>(&'a Mem, std::sync::atomic::AtomicUsize);
        impl SecretStore for CountsDeletes<'_> {
            fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
                Fake(self.0).get(key)
            }
            fn set(&self, _: &str, _: &str) -> Result<(), AppError> {
                unreachable!()
            }
            fn delete(&self, key: &str) -> Result<(), AppError> {
                self.1.fetch_add(1, Ordering::SeqCst);
                SecretStore::delete(&Fake(self.0), key)
            }
        }
        for (macos, newer) in [(false, false), (false, true), (true, false), (true, true)] {
            let mem = Mem::default();
            let refused = error_body("invalid_grant", "AADSTS700082");
            let fake = FakeIdentity::new(&[(400, refused.as_str()); 2]);
            let secrets = CountsDeletes(&mem, Default::default());
            let auth = Identity(fake.clone());
            let app = AppService::new(FakeSource::default(), auth, secrets, Fake(&mem))
                .holding_sign_in(macos);
            let connection = Connection {
                server_url: "https://dev.azure.com".into(),
                collection: format!("shared-refusal-{macos}-{newer}"),
                auth: AuthKind::Entra,
                ..Connection::default()
            };
            let key = connection.entra_token_key();
            let save = |token: &str| mem.secrets.borrow_mut().insert(key.clone(), token.into());
            save("synthetic-refresh-0");
            let first = app.saved_secret(&key).unwrap().unwrap();
            let start = || app.watched(&connection, key.clone(), first.clone(), 0);
            let (a, b) = (start().unwrap(), start().unwrap());
            fake.pause(true);
            let (mut one, mut two) = (a.renew(None), b.renew(None));
            assert!(poll_once(&mut one).is_pending() && poll_once(&mut two).is_pending());
            if newer {
                save("synthetic-refresh-newer");
            }
            fake.pause(false);
            let (one, two) = (one.await.unwrap_err(), two.await.unwrap_err());
            assert_eq!(one.code, ErrorCode::NoToken);
            assert_eq!(one, two);
            drop(a);
            drop(b);
            assert_eq!(fake.requests().len(), 1);
            assert_eq!(app.secrets.1.load(Ordering::SeqCst), usize::from(!newer));
            let expected = newer.then_some("synthetic-refresh-newer");
            assert_eq!(entra_saved(&mem).as_deref(), expected);
        }
    }

    // Another process acts between the comparison and the save.
    struct CliDuringSave<'a> {
        mem: &'a Mem,
        login: bool,
        connection: Mutex<Option<Connection>>,
    }
    impl SecretStore for CliDuringSave<'_> {
        fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
            Fake(self.mem).get(key)
        }
        fn set(&self, key: &str, token: &str) -> Result<(), AppError> {
            if let Some(connection) = self.connection.lock().unwrap().take() {
                let auth = RotatingFactory::default();
                let mem = self.mem;
                let cli = AppService::new(FakeSource::default(), auth, Fake(mem), Fake(mem));
                if self.login {
                    let other = Secret::new("synthetic-refresh-other");
                    cli.store_token(&connection, &other)?;
                } else {
                    cli.forget_token(&connection)?;
                }
            }
            Fake(self.mem).set(key, token)
        }
        fn delete(&self, key: &str) -> Result<(), AppError> {
            SecretStore::delete(&Fake(self.mem), key)
        }
    }

    #[tokio::test]
    async fn a_login_or_logout_of_another_process_during_the_save_never_brings_the_old_one_back() {
        for login in [false, true] {
            let mem = Mem::default();
            let secrets = CliDuringSave {
                mem: &mem,
                login,
                connection: Mutex::default(),
            };
            let (app, connection) = entra_app(&mem, secrets);
            let a = entra_request(&app, &connection);
            *app.secrets.connection.lock().unwrap() = Some(connection.clone());
            a.renew(None).await.unwrap();
            a.renew(None).await.unwrap();
            drop(a);
            assert_eq!(entra_saved(&mem), None);
        }
    }

    #[tokio::test]
    async fn a_logout_changes_the_marker_before_it_deletes() {
        struct MarkerAtDelete<'a>(&'a Mem, Mutex<Vec<u64>>);
        impl SecretStore for MarkerAtDelete<'_> {
            fn get(&self, key: &str) -> Result<Option<Secret>, AppError> {
                Fake(self.0).get(key)
            }
            fn set(&self, _: &str, _: &str) -> Result<(), AppError> {
                unreachable!()
            }
            fn delete(&self, key: &str) -> Result<(), AppError> {
                self.1.lock().unwrap().push(sign_in_marker(&Fake(self.0)));
                SecretStore::delete(&Fake(self.0), key)
            }
        }
        let mem = Mem::default();
        let (app, connection) = entra_app(&mem, MarkerAtDelete(&mem, Mutex::default()));
        let before = app.current_sign_in();
        app.forget_token(&connection).unwrap();
        let seen = app.secrets.1.lock().unwrap();
        assert!(!seen.is_empty() && seen.iter().all(|m| *m > before));
    }

    #[tokio::test]
    async fn a_failed_save_keeps_the_request_and_is_tried_again_at_its_end() {
        for locked in [true, false] {
            for back in [true, false] {
                let mem = Mem::default();
                let (app, connection) = entra_app(&mem, Fake(&mem));
                let fails = if locked {
                    &mem.keyring_locked
                } else {
                    &mem.keyring_down
                };
                let a = entra_request(&app, &connection);
                fails.set(true);
                a.renew(None).await.unwrap();
                let first = Some("synthetic-refresh-0");
                assert_eq!(entra_saved(&mem).as_deref(), first);
                fails.set(!back);
                drop(a);
                let expected = if back {
                    Some("synthetic-refresh-r1")
                } else {
                    first
                };
                assert_eq!(entra_saved(&mem).as_deref(), expected);
                fails.set(false);
                app.list_projects().await.unwrap();
            }
        }
    }
}
