//! Use cases. Depends only on the ports, never on a concrete adapter.
use std::collections::{BTreeSet, HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::domain::cache::Cache;
use crate::domain::dto::{
    AppSnapshot, ProfileSummary, ProjectInfo, Refreshed, SettingsForm, TeamInfo,
};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::history::{plan, HistoryCache, HistoryRequest, HistoryResult};
use crate::domain::profile::{new_profile_id, Detection, Profile};
use crate::domain::profile_rules::{
    adopt_profiles, check_delete, fill_defaults, fill_new_fields, filled_notice, needs_new_fields,
    prepare_save, tidy_declined,
};
use crate::domain::secret::Secret;
use crate::domain::settings::{
    is_provisional_id, is_valid_id, resolve_profile, AuthKind, Connection, ProfileSource,
    ProjectEntry, ProjectOverlay, Settings, Target,
};
use crate::services::ports::{
    AuthExchange, AuthFactory, Authenticator, BoxFuture, CacheStore, HistorySource, PresetCatalog,
    ProcessSource, ProfileStore, ProjectSource, SecretStore, SettingsStore, WorkItemSource,
};

/// `S`: server (items, process, projects). `A`: authenticators. `K`: keyring.
/// `F`: files (settings, profiles, caches). `Q`: built-in presets.
pub struct AppService<S, A, K, F, Q> {
    source: S,
    auth: A,
    secrets: K,
    files: F,
    presets: Q,
    /// Held while the keyring is read for a move or written, and while the settings or the
    /// profiles are read, changed and saved (never across a request): a token move,
    /// `clear_token`, a settings or profile save and `learn_active` never interleave.
    write_lock: Mutex<()>,
    /// The projects (`lookup_key`) whose GUID or process `learn_active` could not learn in
    /// this session although the server answered, so a refresh does not ask again. Memory
    /// only; emptied by a settings save.
    failed_lookups: Mutex<HashSet<String>>,
    /// The projects (ids) migrated from 0.3 whose process is still unknown, recognised at each
    /// launch (`with_migrated_projects`): only such a project, once its process is learnt,
    /// makes a collection default with no process that process's default (`adopt_profiles`).
    migrated: Mutex<HashSet<String>>,
    /// The field list of each process (`field_key`) read this session by `fill_profile`, so it
    /// is asked once. Memory only.
    field_lists: Mutex<HashMap<String, BTreeSet<String>>>,
    /// The past history snapshots of the project caches a settings save dropped, by the scope
    /// they were drawn with (`history_scope`), so switching a project's team and back does not
    /// fetch them again (#159): the next refresh of that scope starts its cache with them.
    /// Memory only, the last `PARKED_SCOPES`, oldest first. Snapshots only: no token or header.
    parked_history: Mutex<Vec<(String, HistoryCache)>>,
    /// Shown to the page in every `AppSnapshot` (`with_warnings`).
    warnings: Vec<String>,
}

/// How many dropped caches' history `AppService::parked_history` keeps.
const PARKED_SCOPES: usize = 4;

/// What history snapshots depend on: the target (server, collection, project, trimmed team),
/// the overlay and the profile (`HistorySource::fetch_history`). Equal scopes draw the same
/// snapshots. Holds no token.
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

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

fn invalid(e: impl ToString) -> AppError {
    AppError::new(ErrorCode::InvalidInput, e.to_string())
}

/// The active project, or an error saying none is selected.
fn active(settings: &Settings) -> Result<&ProjectEntry, AppError> {
    settings
        .active()
        .ok_or_else(|| invalid("No project is selected yet."))
}

/// `project`'s profile among `profiles`, and how it was found.
fn resolve(
    settings: &Settings,
    project: &ProjectEntry,
    profiles: &[Profile],
) -> Option<(Profile, ProfileSource)> {
    let r = resolve_profile(settings, project, |id| profiles.iter().any(|p| p.id == id))?;
    let profile = profiles.iter().find(|p| p.id == r.profile_id)?.clone();
    Some((profile, r.source))
}

/// Whether a project's GUID or process template id is still unknown.
fn needs_learning(project: &ProjectEntry) -> bool {
    is_provisional_id(&project.id) || project.process_template_id.is_empty()
}

/// Whether two project names are the same: names are case-insensitive (Unicode lowercase, as
/// `provisional_project_id` and the page compare them), surrounding blanks aside.
fn same_project_name(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

/// The project `id` of a connection, for `AppService::failed_lookups`.
fn lookup_key(settings: &Settings, id: &str) -> String {
    format!("{}\n{}", settings.connection.token_key(), id)
}

/// Applies what the server says about the project `id` (`info`) to `settings`: the GUID
/// replaces a provisional id (if no other entry has it, `active_project` following) and an
/// unknown process is filled in. The project's id after that, if anything changed.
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

/// Whether `id` names one of `profiles`, for the rules of `profile_rules`.
fn saved(profiles: &[Profile]) -> impl Fn(&str) -> bool + '_ {
    |id| profiles.iter().any(|p| p.id == id)
}

/// Saves the profiles `adopt_profiles` stamped with a process, once the settings are saved.
/// Best effort: a profile whose file cannot be saved keeps no process template id, and stays
/// the process default the settings name.
fn save_adopted<F: ProfileStore>(files: &F, adopted: &[Profile]) {
    for profile in adopted {
        let _ = ProfileStore::save(files, profile);
    }
}

impl<S, A, K, F, Q> AppService<S, A, K, F, Q>
where
    S: WorkItemSource + ProcessSource + ProjectSource,
    A: AuthFactory,
    K: SecretStore,
    F: SettingsStore + ProfileStore + CacheStore,
    Q: PresetCatalog,
{
    pub fn new(source: S, auth: A, secrets: K, files: F, presets: Q) -> Self {
        AppService {
            source,
            auth,
            secrets,
            files,
            presets,
            write_lock: Mutex::new(()),
            failed_lookups: Mutex::new(HashSet::new()),
            migrated: Mutex::new(HashSet::new()),
            field_lists: Mutex::new(HashMap::new()),
            parked_history: Mutex::new(Vec::new()),
            warnings: Vec::new(),
        }
    }

    /// Warnings from startup (e.g. the migration of the previous version's files), shown to
    /// the page until the app restarts.
    pub fn with_warnings(mut self, warnings: Vec<String>) -> Self {
        self.warnings = warnings;
        self
    }

    /// Marks the projects of the saved settings still as the migration from 0.3 left them (call
    /// it at each launch). `legacy`: what the 0.3 files kept in the migration's backup said,
    /// the project's name and the id the migration gave the 0.3 profile (one pair per backup).
    /// A project matches while it has that name, no pin and no process, and that profile is the
    /// collection default with no process: so a first lookup that failed at the launch of the
    /// upgrade is made up for at a later one. See `AppService::migrated`.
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
        self.migrated
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn lock_writes(&self) -> MutexGuard<'_, ()> {
        self.write_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn failed_lookups(&self) -> MutexGuard<'_, HashSet<String>> {
        self.failed_lookups
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn parked_history(&self) -> MutexGuard<'_, Vec<(String, HistoryCache)>> {
        self.parked_history
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Keeps `history` for `scope` (`parked_history`), replacing what that scope had; the
    /// oldest scope goes beyond `PARKED_SCOPES`. Nothing for an empty history.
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

    /// Takes the history parked for `scope`, if any.
    fn take_parked_history(&self, scope: &str) -> Option<HistoryCache> {
        let mut parked = self.parked_history();
        let at = parked.iter().position(|(s, _)| s == scope)?;
        Some(parked.remove(at).1)
    }

    fn field_lists(&self) -> MutexGuard<'_, HashMap<String, BTreeSet<String>>> {
        self.field_lists
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn settings(&self) -> Result<Settings, AppError> {
        SettingsStore::load(&self.files).ok_or_else(|| invalid("Settings are not configured yet."))
    }

    /// Whether a token is stored for the connection, under its key or (not moved yet) under
    /// the 0.3 key the migration recorded. Reads only.
    fn has_token(&self, settings: &Settings) -> bool {
        let found = |key: &str| matches!(self.secrets.get(key), Ok(Some(_)));
        // Entra ID: the refresh token of a finished sign-in.
        if settings.connection.auth == AuthKind::Entra {
            return found(&settings.connection.entra_token_key());
        }
        found(&settings.connection.token_key())
            || settings
                .legacy_keyring_account
                .as_deref()
                .is_some_and(found)
    }

    /// Forgets the 0.3 key in the saved settings, if it is still `legacy`.
    fn forget_legacy_key(&self, legacy: &str) -> Result<(), AppError> {
        match SettingsStore::load(&self.files) {
            Some(mut s) if s.legacy_keyring_account.as_deref() == Some(legacy) => {
                s.legacy_keyring_account = None;
                SettingsStore::save(&self.files, &s)
            }
            _ => Ok(()),
        }
    }

    /// The connection's token, when a request needs it. A token saved by 0.3 (under the key
    /// the migration recorded, `Settings::legacy_keyring_account`) is moved then: written under the
    /// connection's key, deleted under the old one, and the old key forgotten. After that only
    /// the connection's key is used, so no other connection's entry is ever touched.
    fn token(&self, settings: &Settings) -> Result<Option<Secret>, AppError> {
        let _guard = self.lock_writes();
        let key = settings.connection.token_key();
        if let Some(token) = self.secrets.get(&key)? {
            return Ok(Some(token));
        }
        let Some(legacy) = settings.legacy_keyring_account.as_deref() else {
            return Ok(None);
        };
        let token = self.secrets.get(legacy)?;
        if let Some(t) = &token {
            self.secrets.set(&key, t.expose())?;
        }
        // If the delete fails, the key is kept so `clear_token` deletes the entry later.
        if self.secrets.delete(legacy).is_ok() {
            self.forget_legacy_key(legacy)?;
        }
        Ok(token)
    }

    /// The authenticator for the connection, for one use case. A PAT must be stored; Windows
    /// auth needs none. Entra ID: the stored refresh token, else one step of the code sign-in
    /// (`AuthFactory::sign_in`, started only with `code_sign_in`; its `NoToken` error tells the
    /// user what to do; the refresh token is stored once the user signed in). The access token
    /// is had here, before any
    /// request. Every renewal is kept (`AuthHandle`): a rotated refresh token replaces the
    /// stored one, and one the identity platform refused is deleted, so the next attempt signs
    /// in again.
    async fn authenticator(&self, settings: &Settings) -> Result<AuthHandle<'_, K>, AppError> {
        self.authenticator_with(settings, false).await
    }

    async fn authenticator_with(
        &self,
        settings: &Settings,
        code_sign_in: bool,
    ) -> Result<AuthHandle<'_, K>, AppError> {
        let connection = &settings.connection;
        let token = match connection.auth {
            AuthKind::Pat => Some(self.token(settings)?.ok_or_else(|| {
                AppError::new(ErrorCode::NoToken, "No access token saved for this server.")
            })?),
            AuthKind::Windows => None,
            AuthKind::Entra => return self.entra_authenticator(connection, code_sign_in).await,
        };
        Ok(AuthHandle {
            auth: self.auth.authenticator(connection, token)?,
            keep: None,
        })
    }

    async fn entra_authenticator(
        &self,
        connection: &Connection,
        code_sign_in: bool,
    ) -> Result<AuthHandle<'_, K>, AppError> {
        let key = connection.entra_token_key();
        let stored = self.secrets.get(&key)?;
        let refresh_token = match stored {
            Some(token) => token,
            None => {
                let token = self.auth.sign_in(connection, code_sign_in).await?;
                let _guard = self.lock_writes();
                self.secrets.set(&key, token.expose())?;
                token
            }
        };
        let refused = Arc::new(AtomicBool::new(false));
        let inner = self
            .auth
            .authenticator(connection, Some(refresh_token.clone()))?;
        let handle = AuthHandle {
            auth: Box::new(Watched {
                inner,
                refused: refused.clone(),
            }),
            keep: Some(Keep {
                secrets: &self.secrets,
                write_lock: &self.write_lock,
                key,
                stored: refresh_token,
                refused,
            }),
        };
        // On an error, the handle is dropped here: a refused refresh token is deleted.
        handle.renew(None).await?;
        Ok(handle)
    }

    /// What the page shows: settings, token presence, the active project's profile, every
    /// profile, and the active project's cache if it matches the settings.
    pub fn load_state(&self) -> AppSnapshot {
        let settings = SettingsStore::load(&self.files);
        let has_token = settings.as_ref().is_some_and(|s| self.has_token(s));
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
            })
            .collect();
        let (profile, profile_source) = resolved.unzip();
        AppSnapshot {
            settings,
            has_token,
            profile,
            profile_source,
            profiles: summaries,
            fetched_at: cache.as_ref().map(|c| c.fetched_at),
            data: cache.map(|c| c.data),
            warnings: self.warnings.clone(),
        }
    }

    /// The active project's GUID and process template id, learnt while either is unknown with
    /// one request (`ProjectSource::project_info`: by name while the id is provisional, else by
    /// id): the entry takes the GUID, `active_project` follows, the provisional cache file is
    /// renamed to it, and the settings are saved. So the project's process default applies
    /// from now on (`adopt_profiles`). Best effort: if the lookup fails or does not say (e.g.
    /// the GUID but no process), what is still unknown stays so. When the server answered (the
    /// project, or `NotFound`), the project (under its id before and after) is remembered for
    /// the session so a refresh (`explicit` false) does not ask again; a detection or
    /// `learn_project` (`explicit`) or a settings save does. A request that failed otherwise
    /// (network, TLS, sign-in, server error, e.g. before a VPN is up) is asked again by the
    /// next refresh.
    /// Returns the settings as saved now.
    async fn learn_active(
        &self,
        settings: Settings,
        auth: &dyn Authenticator,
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
            .project_info(&settings.connection, query, auth)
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
        let _guard = self.lock_writes();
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

    /// Fetches the active project with its profile and overlay. Never detects. Signs in first,
    /// so a connection without a sign-in says so before a missing profile. Then learns the
    /// project's GUID and process if they are unknown (`learn_active`).
    pub async fn refresh(&self) -> Result<Refreshed, AppError> {
        self.refresh_with(false).await
    }

    /// `refresh`; with `code_sign_in` (the user asked to sign in with a code), an Entra ID
    /// connection without a sign-in starts the device code sign-in. Without it, such a
    /// connection gets a `NoToken` error that asks for the browser sign-in.
    pub async fn refresh_with(&self, code_sign_in: bool) -> Result<Refreshed, AppError> {
        let settings = self.settings()?;
        let profiles = ProfileStore::list(&self.files);
        let no_profile = || {
            AppError::new(
                ErrorCode::NoProfile,
                "No process profile yet: detect it or load a preset.",
            )
        };
        active(&settings)?;
        let auth = self.authenticator_with(&settings, code_sign_in).await?;
        resolve(&settings, active(&settings)?, &profiles).ok_or_else(no_profile)?;
        let made_for = settings.connection.clone();
        let settings = self.learn_active(settings, auth.as_ref(), false).await;
        same_connection(&made_for, &settings)?;
        let project = active(&settings)?;
        let (profile, _) = resolve(&settings, project, &profiles).ok_or_else(no_profile)?;
        let target = settings.target(project);
        let scope = history_scope(&target, &project.overlay, &profile);
        let (profile, notice) = self
            .fill_profile(&settings, project, &target, profile, auth.as_ref())
            .await;
        let data = self
            .source
            .fetch_all(&target, &profile, &project.overlay, auth.as_ref())
            .await?;
        let fetched_at = now();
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
                fetched_at,
                data: data.clone(),
                history,
            },
        )?;
        Ok(Refreshed {
            data,
            fetched_at,
            profile: notice.is_some().then_some(profile),
            notice,
        })
    }

    /// Fills the new optional fields `profile` (saved) has unset from the server's field list
    /// (`profile_rules::fill_new_fields`) and saves it. The list is asked only while such a field
    /// is unset, once per process and session (`field_lists`). A set field is never changed; one
    /// the server lacks stays unset. Best effort: if the request or the save fails, the profile
    /// stays as it is. Returns the profile to fetch with, and what to tell the user.
    async fn fill_profile(
        &self,
        settings: &Settings,
        project: &ProjectEntry,
        target: &Target,
        profile: Profile,
        auth: &dyn Authenticator,
    ) -> (Profile, Option<String>) {
        let presets = self.presets.presets();
        if profile.id.is_empty() || !needs_new_fields(&profile, &presets) {
            return (profile, None);
        }
        let process = match project.process_template_id.as_str() {
            "" => &project.id,
            t => t,
        };
        let key = lookup_key(settings, process);
        let known = self.field_lists().get(&key).cloned();
        let names = match known {
            Some(names) => names,
            None => match self.source.field_names(target, auth).await {
                Ok(names) => {
                    self.field_lists().insert(key, names.clone());
                    names
                }
                Err(_) => return (profile, None),
            },
        };
        // Applied to the profile as saved now: the page may have saved it during the request.
        let _guard = self.lock_writes();
        let Some(mut fresh) = ProfileStore::load(&self.files, &profile.id) else {
            return (profile, None);
        };
        let filled = fill_new_fields(&mut fresh, &presets, &names);
        if filled.is_empty() || ProfileStore::save(&self.files, &fresh).is_err() {
            return (profile, None);
        }
        (fresh, Some(filled_notice(&filled)))
    }

    /// Learns the active project's GUID and process now, while either is unknown (after a
    /// settings save added it), with one lookup (`learn_active`), and returns the state.
    pub async fn learn_project(&self) -> Result<AppSnapshot, AppError> {
        let settings = self.settings()?;
        if active(&settings).is_ok_and(needs_learning) {
            let auth = self.authenticator(&settings).await?;
            self.learn_active(settings, auth.as_ref(), true).await;
        }
        Ok(self.load_state())
    }

    /// Detects the active project's process. The result is for review; it is not saved. First
    /// learns the project's GUID and process if they are unknown (`learn_active`).
    pub async fn detect_profile(&self) -> Result<Detection, AppError> {
        let settings = self.settings()?;
        active(&settings)?;
        let auth = self.authenticator(&settings).await?;
        let made_for = settings.connection.clone();
        let settings = self.learn_active(settings, auth.as_ref(), true).await;
        same_connection(&made_for, &settings)?;
        let target = settings.target(active(&settings)?);
        let presets = self.presets.presets();
        self.source.detect(&target, auth.as_ref(), &presets).await
    }

    /// Saves a process profile (detected, preset, imported or edited) and, if given, the
    /// overlay of one project: `project_id`, or the active project when `None`. A profile
    /// without an id gets a new one, and takes that project's process template id if it names
    /// none. A new profile (e.g. a fork of a shared one), or one saved for a project that had
    /// none, is pinned on that project; an edited profile the project already follows (e.g. a
    /// shared default) is not. A profile with a process template id becomes the default of that
    /// process if it has none, so the next project on it reuses the profile. If the collection
    /// has no default profile yet, this one becomes it. The caches of the projects using the
    /// profile, and of the project whose overlay changed, were drawn with the old ones, so they
    /// are dropped.
    pub fn save_profile(
        &self,
        mut profile: Profile,
        overlay: Option<ProjectOverlay>,
        project_id: Option<String>,
    ) -> Result<AppSnapshot, AppError> {
        profile.validate()?;
        tidy_declined(&mut profile);
        let _guard = self.lock_writes();
        let mut settings = SettingsStore::load(&self.files);
        let target = match (settings.as_ref(), project_id) {
            (None, _) => None,
            (Some(s), Some(id)) => Some(
                s.projects
                    .iter()
                    .find(|p| p.id == id)
                    .ok_or_else(|| invalid("This project is not tracked."))?,
            ),
            (Some(s), None) => s.active(),
        };
        if overlay.is_some() {
            let s = settings
                .as_ref()
                .ok_or_else(|| invalid("Settings are not configured yet."))?;
            if target.is_none() {
                active(s)?;
            }
        }
        let mut profiles = ProfileStore::list(&self.files);
        let is_new = profile.id.is_empty();
        // Decided before the save: whether the project had a profile at all.
        let pin = match (settings.as_ref(), target) {
            (Some(s), Some(p)) => {
                prepare_save(s, p, &mut profile, saved(&profiles)).then(|| p.id.clone())
            }
            _ => None,
        };
        let target_id = target.map(|p| p.id.clone());
        if is_new {
            let taken: Vec<&str> = profiles.iter().map(|p| p.id.as_str()).collect();
            profile.id = new_profile_id(&profile.name, &taken);
        }
        ProfileStore::save(&self.files, &profile)?;
        profiles.retain(|p| p.id != profile.id);
        profiles.push(profile.clone());
        let changed_overlay = overlay.is_some().then(|| target_id.clone()).flatten();
        if let Some(s) = settings.as_mut() {
            for p in s.projects.iter_mut() {
                if changed_overlay.as_ref() == Some(&p.id) {
                    if let Some(o) = &overlay {
                        p.overlay = o.clone();
                    }
                }
                if pin.as_ref() == Some(&p.id) {
                    p.profile_id = Some(profile.id.clone());
                }
            }
            fill_defaults(
                s,
                &profile.id,
                &profile.process_template_id,
                saved(&profiles),
            );
            SettingsStore::save(&self.files, s)?;
            for p in &s.projects {
                let uses = resolve(s, p, &profiles).is_some_and(|(r, _)| r.id == profile.id);
                if uses || changed_overlay.as_ref() == Some(&p.id) {
                    CacheStore::clear(&self.files, &p.id);
                }
            }
        }
        Ok(self.load_state())
    }

    /// Deletes a saved profile no one uses: no tracked project is pinned on it or resolves to
    /// it, and it is neither a process's default nor the collection default. Checked here, on
    /// the saved settings, whatever the page showed. Only the local profile file is removed.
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
        self.presets.presets()
    }

    /// The projects of the collection (`list_projects`).
    pub async fn list_projects(&self) -> Result<Vec<ProjectInfo>, AppError> {
        let settings = self.settings()?;
        let auth = self.authenticator(&settings).await?;
        self.source
            .list_projects(&settings.connection, auth.as_ref())
            .await
    }

    /// The teams of a project of the collection (`list_teams`).
    pub async fn list_teams(&self, project_id: &str) -> Result<Vec<TeamInfo>, AppError> {
        let settings = self.settings()?;
        let auth = self.authenticator(&settings).await?;
        self.source
            .list_teams(&settings.connection, project_id, auth.as_ref())
            .await
    }

    /// Saves the settings (normalised) and, if one was typed, the connection's token. A typed
    /// token replaces a 0.3 token not moved yet, which is then deleted. The 0.3 key is kept
    /// only while the connection stays the same, never taken from the form. The cache of a
    /// project that is no longer tracked, whose overlay changed, or whose profile changed (a
    /// new pin, process default or collection default), is dropped.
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
            // A blank token (empty or only whitespace) keeps the stored one.
            let token = form.token.trim();
            if !token.is_empty() {
                self.secrets.set(&settings.connection.token_key(), token)?;
                if let Some(legacy) = &settings.legacy_keyring_account {
                    if self.secrets.delete(legacy).is_ok() {
                        settings.legacy_keyring_account = None;
                    }
                }
            }
            // Projects migrated from 0.3 whose process the page learnt (or the user picked)
            // since the last save.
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
            let adopted = adopt_profiles(&mut settings, &profiles, &migrated, saved(&profiles));
            SettingsStore::save(&self.files, &settings)?;
            save_adopted(&self.files, &adopted);
            self.failed_lookups().clear();
            for (o, p) in old
                .iter()
                .flat_map(|o| o.projects.iter().map(move |p| (o, p)))
            {
                let kept = settings.projects.iter().find(|n| n.id == p.id);
                // A cache was fetched for one overlay, team and profile.
                if kept.is_none_or(|n| {
                    n.overlay != p.overlay
                        || n.team.trim() != p.team.trim()
                        || uses(&settings, n) != uses(o, p)
                }) {
                    // Its history stays valid for the scope it was drawn with.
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
        }
        Ok(self.load_state())
    }

    /// Entra ID: signs in in the system browser (`open` opens it at the address it is given)
    /// and stores the refresh token in the keyring, replacing a previous sign-in. The saved
    /// connection must use Entra ID. On failure nothing is stored; the device code sign-in
    /// (`refresh_with`) stays available.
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
        {
            let _guard = self.lock_writes();
            self.secrets
                .set(&connection.entra_token_key(), token.expose())?;
        }
        Ok(self.load_state())
    }

    /// Deletes the connection's token, its Entra ID sign-in, and a 0.3 token not moved yet.
    pub fn clear_token(&self) -> Result<AppSnapshot, AppError> {
        if let Some(s) = SettingsStore::load(&self.files) {
            let _guard = self.lock_writes();
            self.secrets.delete(&s.connection.token_key())?;
            self.secrets.delete(&s.connection.entra_token_key())?;
            // The access token held in memory goes too: no request uses it after this.
            self.auth.sign_out(&s.connection);
            if let Some(legacy) = &s.legacy_keyring_account {
                self.secrets.delete(legacy)?;
                self.forget_legacy_key(legacy)?;
            }
        }
        Ok(self.load_state())
    }

    /// Browser URL of a work item of the active project, built from settings (never from
    /// server-supplied text).
    pub fn item_url(&self, id: u32) -> Result<String, AppError> {
        let settings = self.settings()?;
        Ok(settings.target(active(&settings)?).item_url(id))
    }
}

impl<S, A, K, F, Q> AppService<S, A, K, F, Q>
where
    S: WorkItemSource + ProcessSource + ProjectSource + HistorySource,
    A: AuthFactory,
    K: SecretStore,
    F: SettingsStore + ProfileStore + CacheStore,
    Q: PresetCatalog,
{
    /// History snapshots of the active project (pace charts), with its profile, overlay and
    /// team, as `refresh` fetches. Past instants come from the project's cache
    /// (`Cache::history`) when it holds them; the others are fetched in one
    /// `HistorySource::fetch_history` call, and the past ones among them are added to the
    /// cache (only if a cache for the target exists: history follows a refresh). The answer
    /// keeps the request's order (`domain::history::plan`).
    pub async fn history(&self, request: HistoryRequest) -> Result<HistoryResult, AppError> {
        let planned = plan(&request, now())?;
        let settings = self.settings()?;
        let project = active(&settings)?;
        let profiles = ProfileStore::list(&self.files);
        let (profile, _) = resolve(&settings, project, &profiles).ok_or_else(|| {
            AppError::new(
                ErrorCode::NoProfile,
                "No process profile yet: detect it or load a preset.",
            )
        })?;
        let target = settings.target(project);
        let iteration = request.iteration.clone();
        let cached = CacheStore::load(&self.files, &project.id)
            .filter(|c| c.is_for(&target))
            .map(|c| c.history)
            .unwrap_or_default();
        let missing: Vec<String> = planned
            .instants
            .iter()
            .filter(|i| cached.get(iteration.as_deref(), i).is_none())
            .cloned()
            .collect();
        let mut fetched = HistoryResult::default();
        if !missing.is_empty() {
            let auth = self.authenticator(&settings).await?;
            let ask = HistoryRequest {
                instants: missing,
                iteration: iteration.clone(),
            };
            fetched = self
                .source
                .fetch_history(&target, &profile, &project.overlay, &ask, auth.as_ref())
                .await?;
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

/// An authenticator for the length of one use case (`AppService::authenticator`). Entra ID:
/// every renewal of the access token is watched (`Watched`: before a request, near its expiry,
/// after a refusal), and when the handle is dropped, at the end of the use case on every path,
/// a refresh token the identity platform rotated replaces the stored one, and one it refused
/// is deleted (`Keep`).
struct AuthHandle<'s, K: SecretStore> {
    auth: Box<dyn Authenticator>,
    keep: Option<Keep<'s, K>>,
}

/// Where an Entra ID refresh token is kept, and the one the use case started with.
struct Keep<'s, K> {
    secrets: &'s K,
    write_lock: &'s Mutex<()>,
    key: String,
    stored: Secret,
    refused: Arc<AtomicBool>,
}

impl<K: SecretStore> std::ops::Deref for AuthHandle<'_, K> {
    type Target = Box<dyn Authenticator>;

    fn deref(&self) -> &Self::Target {
        &self.auth
    }
}

impl<K: SecretStore> Drop for AuthHandle<'_, K> {
    fn drop(&mut self) {
        let Some(keep) = &self.keep else {
            return;
        };
        let _guard = keep
            .write_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Only while the entry is still the one this use case started with: a Forget token or
        // a new sign-in since then wins.
        if !matches!(keep.secrets.get(&keep.key), Ok(Some(current)) if current == keep.stored) {
            return;
        }
        // Errors are dropped: the stored refresh token stays, which is still usable or
        // refused at the next attempt.
        if keep.refused.load(Ordering::SeqCst) {
            let _ = keep.secrets.delete(&keep.key);
        } else if let Some(rotated) = self.auth.new_refresh_token() {
            if rotated != keep.stored {
                let _ = keep.secrets.set(&keep.key, rotated.expose());
            }
        }
    }
}

/// Fails unless `settings` (reloaded by `learn_active`) still have the connection the
/// authenticator was `made_for`: its credentials (an Entra ID token, a PAT) never go to a
/// connection changed meanwhile. The user runs the action again, with the new settings.
fn same_connection(made_for: &Connection, settings: &Settings) -> Result<(), AppError> {
    if settings.connection == *made_for {
        Ok(())
    } else {
        Err(AppError::new(
            ErrorCode::InvalidInput,
            "The connection settings changed during the request. Try again.",
        ))
    }
}

/// An authenticator whose renewals are watched: a `NoToken` error from `renew` means the
/// identity platform refused the refresh token.
struct Watched {
    inner: Box<dyn Authenticator>,
    refused: Arc<AtomicBool>,
}

impl Authenticator for Watched {
    fn begin(&self, host: &str) -> Result<Box<dyn AuthExchange>, AppError> {
        self.inner.begin(host)
    }

    fn renew<'a>(&'a self, rejected: Option<&'a Secret>) -> BoxFuture<'a, Result<bool, AppError>> {
        Box::pin(async move {
            let result = self.inner.renew(rejected).await;
            if matches!(&result, Err(e) if e.code == ErrorCode::NoToken) {
                self.refused.store(true, Ordering::SeqCst);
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
    use std::cell::RefCell;
    use std::collections::{BTreeMap, HashMap};

    use super::*;
    use crate::domain::profile::{ProfileOrigin, PROFILE_FORMAT};
    use crate::domain::settings::Connection;
    use crate::domain::settings::{Target, Theme};
    use crate::domain::work_item::Snapshot;
    use crate::services::ports::AuthExchange;

    /// Settings saved by the page while a request runs: `Mem` takes them at its next load.
    type Meanwhile = Arc<Mutex<Option<Settings>>>;

    /// Counts the project lookups (`project_info`). `down`: they fail as if the server could
    /// not be reached. `field_reads` counts the field lists; `no_activated`: they lack the
    /// activated date. `edit_on_lookup`: settings saved during the next lookup.
    #[derive(Default)]
    struct FakeSource {
        lookups: std::sync::atomic::AtomicUsize,
        down: std::sync::atomic::AtomicBool,
        field_reads: std::sync::atomic::AtomicUsize,
        no_activated: std::sync::atomic::AtomicBool,
        edit_on_lookup: Mutex<Option<(Settings, Meanwhile)>>,
    }
    impl WorkItemSource for FakeSource {
        async fn fetch_all(
            &self,
            _: &Target,
            _: &Profile,
            _: &ProjectOverlay,
            _: &dyn Authenticator,
        ) -> Result<Snapshot, AppError> {
            Ok(Snapshot::default())
        }
    }
    impl ProcessSource for FakeSource {
        async fn detect(
            &self,
            _: &Target,
            _: &dyn Authenticator,
            presets: &[Profile],
        ) -> Result<Detection, AppError> {
            Ok(Detection {
                profile: presets[0].clone(),
                notes: vec![],
                closest_preset: None,
                custom_text_fields: vec![],
                server_fields: vec![],
            })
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
    }
    impl ProjectSource for FakeSource {
        async fn list_projects(
            &self,
            _: &Connection,
            _: &dyn Authenticator,
        ) -> Result<Vec<ProjectInfo>, AppError> {
            // Only "Learnt", "Étoile" and "Partial" (whose process the server does not say) are
            // known.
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
            _: &Connection,
            token: Option<Secret>,
        ) -> Result<Box<dyn Authenticator>, AppError> {
            assert_eq!(token.unwrap().expose(), "secret");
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
    struct Presets;
    impl PresetCatalog for Presets {
        fn presets(&self) -> Vec<Profile> {
            vec![profile()]
        }
    }
    #[derive(Default)]
    struct Mem {
        secrets: RefCell<HashMap<String, String>>,
        settings: RefCell<Option<Settings>>,
        profiles: RefCell<BTreeMap<String, Profile>>,
        cache: RefCell<HashMap<String, Cache>>,
        meanwhile: Meanwhile,
    }
    struct Fake<'a>(&'a Mem);
    impl SecretStore for Fake<'_> {
        fn get(&self, s: &str) -> Result<Option<Secret>, AppError> {
            Ok(self.0.secrets.borrow().get(s).map(Secret::new))
        }
        fn set(&self, s: &str, t: &str) -> Result<(), AppError> {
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
    }
    impl CacheStore for Fake<'_> {
        fn load(&self, id: &str) -> Option<Cache> {
            self.0.cache.borrow().get(id).cloned()
        }
        fn save(&self, id: &str, c: &Cache) -> Result<(), AppError> {
            self.0.cache.borrow_mut().insert(id.into(), c.clone());
            Ok(())
        }
        fn clear(&self, id: &str) {
            self.0.cache.borrow_mut().remove(id);
        }
    }

    type TestApp<'a> = AppService<FakeSource, FakeAuth, Fake<'a>, Fake<'a>, Presets>;
    fn app(mem: &Mem) -> TestApp<'_> {
        AppService::new(
            FakeSource::default(),
            FakeAuth,
            Fake(mem),
            Fake(mem),
            Presets,
        )
    }

    /// The settings dialog's form for one project typed in by name.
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
        let snap = app.save_profile(detected.profile, None, None).unwrap();
        // A new profile is pinned on the project it was saved for, and is the collection default.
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
        // The cache was fetched for the whole project: another team drops it.
        let mut settings = app.load_state().settings.unwrap();
        settings.projects[0].team = "Team A".into();
        let token = String::new();
        let snap = app.save_settings(SettingsForm { settings, token }).unwrap();
        assert!(snap.data.is_none());
    }

    /// The connection changed while the project lookup ran (a settings save, e.g. to a plain
    /// HTTP server): the authenticator made for the old one is not used for the rest.
    #[tokio::test]
    async fn a_connection_changed_during_the_lookup_stops_refresh_and_detection() {
        for detect in [false, true] {
            let mem = Mem::default();
            let app = app(&mem);
            app.save_settings(form("secret")).unwrap();
            app.save_profile(profile(), None, None).unwrap();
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
    async fn refresh_without_token_or_profile_and_cache_of_other_project_are_refused() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form("")).unwrap();
        app.save_profile(profile(), None, None).unwrap();
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::NoToken);
        app.save_settings(form("secret")).unwrap();
        mem.profiles.borrow_mut().clear();
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::NoProfile);
        app.save_profile(profile(), None, None).unwrap();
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
            .save_profile(profile(), None, None)
            .unwrap()
            .profile
            .unwrap();
        app.refresh().await.unwrap();
        // The project follows the collection default instead of a pin.
        for p in &mut mem.settings.borrow_mut().as_mut().unwrap().projects {
            p.profile_id = None;
        }
        let overlay = ProjectOverlay {
            wiql_filter: "[x] = 1".into(),
            ..ProjectOverlay::default()
        };
        let snap = app
            .save_profile(saved.clone(), Some(overlay.clone()), None)
            .unwrap();
        assert_eq!(snap.profiles.len(), 1);
        assert_eq!(snap.profile.unwrap().id, saved.id);
        // Editing the shared default does not pin it.
        assert_eq!(snap.profile_source, Some(ProfileSource::CollectionDefault));
        let project = snap.settings.unwrap().active().unwrap().clone();
        assert_eq!((project.overlay, project.profile_id), (overlay, None));
        assert!(snap.data.is_none(), "the cache is dropped");
    }

    /// A saved profile without the activated date (from before 0.5), used by the active project.
    fn old_profile_saved(app: &TestApp<'_>) -> String {
        app.save_settings(form("secret")).unwrap();
        let mut p = profile();
        p.fields.activated_date = None;
        app.save_profile(p, None, None).unwrap().profile.unwrap().id
    }

    #[tokio::test]
    async fn refresh_fills_a_new_field_the_server_has_and_saves_the_profile() {
        use std::sync::atomic::Ordering::SeqCst;
        let mem = Mem::default();
        let app = app(&mem);
        let id = old_profile_saved(&app);
        let r = app.refresh().await.unwrap();
        assert_eq!(
            r.notice.as_deref(),
            Some("Profile updated: Activated date set from the server.")
        );
        let filled = r.profile.unwrap();
        assert_eq!(filled.fields.activated_date.as_deref(), Some(ACTIVATED));
        assert_eq!(mem.profiles.borrow()[&id], filled, "saved");
        // Told once; nothing is unset any more, so the list is not asked again.
        let r = app.refresh().await.unwrap();
        assert!(r.notice.is_none() && r.profile.is_none());
        assert_eq!(app.source.field_reads.load(SeqCst), 1);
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
        let id = app.save_profile(p, None, None).unwrap().profile.unwrap().id;
        let r = app.refresh().await.unwrap();
        assert!(r.notice.is_none() && r.profile.is_none());
        assert_eq!(
            mem.profiles.borrow()[&id].fields.activated_date.as_deref(),
            Some("Custom.Started")
        );
        assert_eq!(app.source.field_reads.load(SeqCst), 0, "no request");
    }

    /// Projects `a` and `b` on process `t1`, `c` on process `t2`; `a` is active.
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
        };
        f.settings.projects = vec![entry("a", "t1"), entry("b", "t1"), entry("c", "t2")];
        f.settings.active_project = Some("a".into());
        f
    }

    #[test]
    fn a_profile_is_shared_by_process_and_a_fork_is_pinned() {
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(three_projects()).unwrap();
        let snap = app.save_profile(profile(), None, None).unwrap();
        let shared = snap.profile.unwrap();
        assert_eq!(shared.process_template_id, "t1");
        let s = snap.settings.unwrap();
        assert_eq!(s.process_defaults.get("t1"), Some(&shared.id));
        // `b` reuses it by process; `c` (another process) falls back to the collection default.
        assert_eq!(snap.profiles[0].projects, vec!["a", "b", "c"]);
        let source = |s: &Settings, id: &str| {
            let p = s.projects.iter().find(|p| p.id == id).unwrap();
            resolve(s, p, &ProfileStore::list(&Fake(&mem))).map(|(r, src)| (r.id, src))
        };
        assert_eq!(
            source(&s, "b"),
            Some((shared.id.clone(), ProfileSource::ProcessDefault))
        );
        assert_eq!(
            source(&s, "c"),
            Some((shared.id.clone(), ProfileSource::CollectionDefault))
        );
        // Forking it for `b` pins the copy on `b` only; `t1` keeps its default.
        let fork = Profile {
            id: String::new(),
            name: "Fork".into(),
            ..shared.clone()
        };
        let snap = app.save_profile(fork, None, Some("b".into())).unwrap();
        let s = snap.settings.unwrap();
        let (fork_id, src) = source(&s, "b").unwrap();
        assert_ne!(fork_id, shared.id);
        assert_eq!(src, ProfileSource::Pinned);
        assert_eq!(s.process_defaults.get("t1"), Some(&shared.id));
        assert_eq!(source(&s, "a").unwrap().0, shared.id);
    }

    #[tokio::test]
    async fn a_profile_saved_before_the_process_is_known_becomes_its_default() {
        // Learnt on refresh (`learn_active`).
        let mem = Mem::default();
        let app = app(&mem);
        app.save_settings(form_for("DefaultCollection", "Learnt", "secret"))
            .unwrap();
        let saved = app.save_profile(profile(), None, None).unwrap();
        let id = saved.profile.unwrap().id;
        assert!(saved.settings.unwrap().process_defaults.is_empty());
        app.refresh().await.unwrap();
        let snap = app.load_state();
        assert_eq!(snap.profile.unwrap().process_template_id, "t9");
        assert_eq!(snap.settings.unwrap().process_defaults.get("t9"), Some(&id));
        // Learnt by the page, saved with the settings.
        let mem = Mem::default();
        let app = super::tests::app(&mem);
        app.save_settings(form("secret")).unwrap();
        let id = app
            .save_profile(profile(), None, None)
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
    async fn a_failed_lookup_is_not_repeated_by_refresh_in_the_session() {
        let mem = Mem::default();
        let app = app(&mem);
        // "Demo" is unknown to the server: the lookup fails.
        app.save_settings(form("secret")).unwrap();
        app.save_profile(profile(), None, None).unwrap();
        let lookups = || app.source.lookups.load(std::sync::atomic::Ordering::SeqCst);
        app.refresh().await.unwrap();
        app.refresh().await.unwrap();
        app.refresh().await.unwrap();
        assert_eq!(lookups(), 1);
        // A detection asks again.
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
        app.save_profile(profile(), None, None).unwrap();
        let lookups = || app.source.lookups.load(std::sync::atomic::Ordering::SeqCst);
        // E.g. at startup, before the VPN is up.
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
        // The server names it "Étoile".
        app.save_settings(form_for("DefaultCollection", "ÉTOILE", "secret"))
            .unwrap();
        app.save_profile(profile(), None, None).unwrap();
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
        app.save_profile(profile(), None, None).unwrap();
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
        // As the migration from 0.3 leaves it: a provisional project, no pin, the old profile
        // as the collection default with no process.
        app.save_settings(form_for("DefaultCollection", "Learnt", "secret"))
            .unwrap();
        let legacy = app
            .save_profile(profile(), None, None)
            .unwrap()
            .profile
            .unwrap();
        for p in &mut mem.settings.borrow_mut().as_mut().unwrap().projects {
            p.profile_id = None;
        }
        // The next launch, right after the migration.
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
        // As the migration leaves it (the 0.3 project and profile are in its backup).
        app.save_settings(form_for("DefaultCollection", "Learnt", "secret"))
            .unwrap();
        let id = app
            .save_profile(profile(), None, None)
            .unwrap()
            .profile
            .unwrap()
            .id;
        for p in &mut mem.settings.borrow_mut().as_mut().unwrap().projects {
            p.profile_id = None;
        }
        let legacy = [("learnt".to_string(), id.clone())];
        // The launch of the upgrade: the server cannot be reached.
        let app = super::tests::app(&mem).with_migrated_projects(&legacy);
        app.source
            .down
            .store(true, std::sync::atomic::Ordering::SeqCst);
        app.refresh().await.unwrap();
        assert!(is_provisional_id(
            &app.load_state().settings.unwrap().active().unwrap().id
        ));
        // A backup naming another project, or another profile, marks nothing.
        let other = [
            ("Other".to_string(), id.clone()),
            ("Learnt".to_string(), "other".to_string()),
        ];
        let app = super::tests::app(&mem).with_migrated_projects(&other);
        assert!(app.migrated().is_empty());
        // A later launch recognises the migrated project.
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
        // Migrated "Demo" (unknown to the server, so its process stays unknown) on the old
        // profile, the collection default with no process.
        app.save_settings(form("secret")).unwrap();
        let legacy = app
            .save_profile(profile(), None, None)
            .unwrap()
            .profile
            .unwrap();
        for p in &mut mem.settings.borrow_mut().as_mut().unwrap().projects {
            p.profile_id = None;
        }
        let legacy = [("Demo".to_string(), legacy.id)];
        let app = super::tests::app(&mem).with_migrated_projects(&legacy);
        // A new project, added and learnt: its process gets no default from the old profile.
        let mut f = form_for("DefaultCollection", "Learnt", "");
        let mut s = app.load_state().settings.unwrap();
        s.projects.insert(0, f.settings.projects.remove(0));
        // None: the first project becomes the active one.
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
        // `a`'s profile: pinned, process default of `t1` and collection default.
        let shared = app
            .save_profile(profile(), None, None)
            .unwrap()
            .profile
            .unwrap();
        // A fork pinned on `b`, then unpinned: no one uses it.
        let fork = app
            .save_profile(profile(), None, Some("b".into()))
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
        // Pinned again: in use.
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
            .save_profile(profile(), None, None)
            .unwrap()
            .profile
            .unwrap();
        // Saved for `c` (not active): pinned there.
        let s = app
            .save_profile(profile(), None, Some("c".into()))
            .unwrap()
            .settings
            .unwrap();
        let other_id = s.projects[2].profile_id.clone().unwrap();
        // `c` follows the collection default (`first`): no pin, no process default.
        let mut form = three_projects();
        form.settings = app.load_state().settings.unwrap();
        form.token = String::new();
        form.settings.projects[2].profile_id = None;
        form.settings.process_defaults.clear();
        app.save_settings(form.clone()).unwrap();
        app.refresh().await.unwrap();
        assert!(mem.cache.borrow().contains_key("a"));
        form.settings.active_project = Some("c".into());
        app.save_settings(form.clone()).unwrap();
        app.refresh().await.unwrap();
        // The default changes: `c` follows it, `a` is pinned and keeps its cache.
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
        app.save_profile(profile(), None, None).unwrap();
        // As the migration leaves it.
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
        // Loading the state reads only.
        assert!(app.load_state().has_token);
        assert_eq!(keys(), vec![legacy.to_string()]);
        app.refresh().await.unwrap();
        assert_eq!(keys(), vec![format!("{legacy}/DefaultCollection")]);
        assert_eq!(
            app.load_state().settings.unwrap().legacy_keyring_account,
            None
        );
        // One token per collection.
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
            app.save_profile(old, None, None).unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }

    /// Entra ID: the code sign-in steps (`sign_in`, started only when asked for), then the
    /// refresh token the identity platform renewed, as the authenticators of `EntraFake` give
    /// them.
    #[derive(Default)]
    struct EntraFake {
        sign_ins: Mutex<usize>,
        /// `renew` fails with `NoToken` (the refresh token was refused).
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
    }

    #[tokio::test]
    async fn entra_signs_in_step_by_step_and_keeps_only_the_refresh_token() {
        let mem = Mem::default();
        let app: AppService<FakeSource, EntraFake, Fake<'_>, Fake<'_>, Presets> = AppService::new(
            FakeSource::default(),
            EntraFake::default(),
            Fake(&mem),
            Fake(&mem),
            Presets,
        );
        let mut entra = form_for("example-org", "Demo", "");
        entra.settings.connection.server_url = "https://dev.azure.com".into();
        entra.settings.connection.auth = AuthKind::Entra;
        let connection = entra.settings.connection.clone();
        let key = connection.entra_token_key();
        let snap = app.save_settings(entra).unwrap();
        assert!(!snap.has_token);
        app.save_profile(profile(), None, None).unwrap();
        // Not asked for a code: the browser sign-in is asked for, no code sign-in starts.
        let err = app.refresh().await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        assert!(err.message.contains("Sign in with Microsoft"));
        assert_eq!(*app.auth.sign_ins.lock().unwrap(), 0);
        // Asked for a code: the sign-in prompt, nothing stored.
        let err = app.refresh_with(true).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        assert!(err.message.contains("ABCD1234"));
        assert!(mem.secrets.borrow().is_empty());
        // Signed in, at any later request: the refresh token is stored, then replaced by the
        // renewed one.
        app.list_projects().await.unwrap();
        assert_eq!(*app.auth.seen.lock().unwrap(), ["synthetic-refresh-1"]);
        assert_eq!(
            mem.secrets.borrow().get(&key).map(String::as_str),
            Some("synthetic-refresh-2")
        );
        assert!(!mem.secrets.borrow().contains_key(&connection.token_key()));
        assert!(app.load_state().has_token);
        // A refresh token the identity platform refuses is deleted: the next attempt signs in.
        app.auth
            .refused
            .store(true, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            app.list_projects().await.unwrap_err().code,
            ErrorCode::NoToken
        );
        assert!(mem.secrets.borrow().get(&key).is_none());
        assert!(!app.load_state().has_token);
        // Forget token deletes the sign-in too.
        mem.secrets
            .borrow_mut()
            .insert(key.clone(), "synthetic-refresh-3".into());
        app.clear_token().unwrap();
        assert!(mem.secrets.borrow().is_empty());
    }

    /// Entra ID renewals inside requests: `renew` rotates the refresh token on each call, and
    /// refuses it once `refuse` is set (as `EntraAuthenticator` does after a 401 or near the
    /// access token's expiry).
    struct Rotating {
        renewals: Arc<std::sync::atomic::AtomicUsize>,
        refuse: Arc<AtomicBool>,
    }
    impl Authenticator for Rotating {
        fn begin(&self, _: &str) -> Result<Box<dyn AuthExchange>, AppError> {
            unreachable!()
        }
        fn renew<'a>(&'a self, _: Option<&'a Secret>) -> BoxFuture<'a, Result<bool, AppError>> {
            let result = if self.refuse.load(Ordering::SeqCst) {
                Err(AppError::new(ErrorCode::NoToken, "Sign in again."))
            } else {
                self.renewals.fetch_add(1, Ordering::SeqCst);
                Ok(true)
            };
            Box::pin(async move { result })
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
            }))
        }
        fn sign_out(&self, _: &Connection) {
            *self.signed_out.lock().unwrap() += 1;
        }
    }

    #[tokio::test]
    async fn every_entra_renewal_keeps_the_rotated_token_and_drops_a_refused_one() {
        let mem = Mem::default();
        let app: AppService<FakeSource, RotatingFactory, Fake<'_>, Fake<'_>, Presets> =
            AppService::new(
                FakeSource::default(),
                RotatingFactory::default(),
                Fake(&mem),
                Fake(&mem),
                Presets,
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
        // The first renewal, then two in requests (a 401, then near expiry): the last one kept.
        let handle = app.authenticator(&settings).await.unwrap();
        let refused = Secret::new("Bearer synthetic-access-old");
        handle.renew(Some(&refused)).await.unwrap();
        handle.renew(None).await.unwrap();
        drop(handle);
        assert_eq!(stored(&mem).as_deref(), Some("synthetic-refresh-r3"));
        // Refused during a request: deleted.
        let handle = app.authenticator(&settings).await.unwrap();
        app.auth.refuse.store(true, Ordering::SeqCst);
        let err = handle.renew(Some(&refused)).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::NoToken);
        drop(handle);
        assert_eq!(stored(&mem), None);
        // A Forget token during a use case wins over a later rotation, and signs out of memory.
        app.auth.refuse.store(false, Ordering::SeqCst);
        mem.secrets
            .borrow_mut()
            .insert(key.clone(), "synthetic-refresh-0".into());
        let handle = app.authenticator(&settings).await.unwrap();
        app.clear_token().unwrap();
        handle.renew(None).await.unwrap();
        drop(handle);
        assert_eq!(stored(&mem), None);
        assert_eq!(*app.auth.signed_out.lock().unwrap(), 1);
    }
}
