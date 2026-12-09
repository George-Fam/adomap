//! Use cases. Depends only on the ports, never on a concrete adapter.
use std::sync::{Mutex, MutexGuard};
use std::time::{SystemTime, UNIX_EPOCH};

use crate::domain::cache::Cache;
use crate::domain::dto::{
    AppSnapshot, ProfileSummary, ProjectInfo, Refreshed, SettingsForm, TeamInfo,
};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::{new_profile_id, Detection, Profile};
use crate::domain::secret::Secret;
use crate::domain::settings::{
    resolve_profile, AuthKind, ProfileSource, ProjectEntry, ProjectOverlay, Settings,
};
use crate::services::ports::{
    AuthFactory, Authenticator, CacheStore, PresetCatalog, ProcessSource, ProfileStore,
    ProjectSource, SecretStore, SettingsStore, WorkItemSource,
};

/// `S`: server (items, process, projects). `A`: authenticators. `K`: keyring.
/// `F`: files (settings, profiles, caches). `Q`: built-in presets.
pub struct AppService<S, A, K, F, Q> {
    source: S,
    auth: A,
    secrets: K,
    files: F,
    presets: Q,
    /// Held while the keyring is read for a move or written: a token move and `clear_token`
    /// (or a settings save) never interleave.
    token_lock: Mutex<()>,
    /// Shown to the page in every `AppSnapshot` (`with_warnings`).
    warnings: Vec<String>,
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
            token_lock: Mutex::new(()),
            warnings: Vec::new(),
        }
    }

    /// Warnings from startup (e.g. the migration of the previous version's files), shown to
    /// the page until the app restarts.
    pub fn with_warnings(mut self, warnings: Vec<String>) -> Self {
        self.warnings = warnings;
        self
    }

    fn lock_tokens(&self) -> MutexGuard<'_, ()> {
        self.token_lock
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
        let _guard = self.lock_tokens();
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

    /// The authenticator for the connection. A PAT must be stored; Windows auth needs none.
    fn authenticator(&self, settings: &Settings) -> Result<Box<dyn Authenticator>, AppError> {
        let connection = &settings.connection;
        let token = match connection.auth {
            AuthKind::Pat => Some(self.token(settings)?.ok_or_else(|| {
                AppError::new(ErrorCode::NoToken, "No access token saved for this server.")
            })?),
            AuthKind::Windows => None,
        };
        self.auth.authenticator(connection, token)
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
            CacheStore::load(&self.files, &p.id).filter(|c| {
                c.server_url == s.connection.server_url
                    && c.collection == s.connection.collection
                    && c.project == p.name
            })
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

    /// Fetches the active project with its profile and overlay. Never detects.
    pub async fn refresh(&self) -> Result<Refreshed, AppError> {
        let settings = self.settings()?;
        let project = active(&settings)?;
        let (profile, _) = resolve(&settings, project, &ProfileStore::list(&self.files))
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::NoProfile,
                    "No process profile yet: detect it or load a preset.",
                )
            })?;
        let auth = self.authenticator(&settings)?;
        let data = self
            .source
            .fetch_all(
                &settings.target(project),
                &profile,
                &project.overlay,
                auth.as_ref(),
            )
            .await?;
        let fetched_at = now();
        CacheStore::save(
            &self.files,
            &project.id,
            &Cache {
                server_url: settings.connection.server_url.clone(),
                collection: settings.connection.collection.clone(),
                project: project.name.clone(),
                fetched_at,
                data: data.clone(),
            },
        )?;
        Ok(Refreshed { data, fetched_at })
    }

    /// Detects the active project's process. The result is for review; it is not saved.
    pub async fn detect_profile(&self) -> Result<Detection, AppError> {
        let settings = self.settings()?;
        let target = settings.target(active(&settings)?);
        let auth = self.authenticator(&settings)?;
        let presets = self.presets.presets();
        self.source.detect(&target, auth.as_ref(), &presets).await
    }

    /// Saves a process profile (detected, preset, imported or edited) and, if given, the
    /// overlay of one project: `project_id`, or the active project when `None`. A profile
    /// without an id gets a new one. If the collection has no default profile yet, this one
    /// becomes it. The caches of the projects using the profile, and of the project whose
    /// overlay changed, were drawn with the old ones, so they are dropped.
    pub fn save_profile(
        &self,
        mut profile: Profile,
        overlay: Option<ProjectOverlay>,
        project_id: Option<String>,
    ) -> Result<AppSnapshot, AppError> {
        profile.validate()?;
        let mut settings = SettingsStore::load(&self.files);
        let mut changed_overlay = None;
        if let Some(overlay) = overlay {
            let s = settings
                .as_mut()
                .ok_or_else(|| invalid("Settings are not configured yet."))?;
            let id = match project_id {
                Some(id) => id,
                None => active(s)?.id.clone(),
            };
            let p = s
                .projects
                .iter_mut()
                .find(|p| p.id == id)
                .ok_or_else(|| invalid("This project is not tracked."))?;
            p.overlay = overlay;
            changed_overlay = Some(id);
        }
        let mut profiles = ProfileStore::list(&self.files);
        if profile.id.is_empty() {
            let taken: Vec<&str> = profiles.iter().map(|p| p.id.as_str()).collect();
            profile.id = new_profile_id(&profile.name, &taken);
        }
        ProfileStore::save(&self.files, &profile)?;
        profiles.retain(|p| p.id != profile.id);
        profiles.push(profile.clone());
        if let Some(s) = settings.as_mut() {
            let has_default = s
                .default_profile_id
                .as_ref()
                .is_some_and(|d| profiles.iter().any(|p| &p.id == d));
            if !has_default {
                s.default_profile_id = Some(profile.id.clone());
            }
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

    pub fn list_presets(&self) -> Vec<Profile> {
        self.presets.presets()
    }

    /// The projects of the collection (`list_projects`).
    pub async fn list_projects(&self) -> Result<Vec<ProjectInfo>, AppError> {
        let settings = self.settings()?;
        let auth = self.authenticator(&settings)?;
        self.source
            .list_projects(&settings.connection, auth.as_ref())
            .await
    }

    /// The teams of a project of the collection (`list_teams`).
    pub async fn list_teams(&self, project_id: &str) -> Result<Vec<TeamInfo>, AppError> {
        let settings = self.settings()?;
        let auth = self.authenticator(&settings)?;
        self.source
            .list_teams(&settings.connection, project_id, auth.as_ref())
            .await
    }

    /// Saves the settings (normalised) and, if one was typed, the connection's token. A typed
    /// token replaces a 0.3 token not moved yet, which is then deleted. The 0.3 key is kept
    /// only while the connection stays the same, never taken from the form. The cache of a
    /// project that is no longer tracked, or whose overlay changed, is dropped.
    pub fn save_settings(&self, form: SettingsForm) -> Result<AppSnapshot, AppError> {
        let mut settings = form.settings.normalized().map_err(invalid)?;
        {
            let _guard = self.lock_tokens();
            let old = SettingsStore::load(&self.files);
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
            SettingsStore::save(&self.files, &settings)?;
            for p in old.iter().flat_map(|o| &o.projects) {
                let kept = settings.projects.iter().find(|n| n.id == p.id);
                if kept.is_none_or(|n| n.overlay != p.overlay) {
                    CacheStore::clear(&self.files, &p.id);
                }
            }
        }
        Ok(self.load_state())
    }

    /// Deletes the connection's token, and a 0.3 token not moved yet.
    pub fn clear_token(&self) -> Result<AppSnapshot, AppError> {
        if let Some(s) = SettingsStore::load(&self.files) {
            let _guard = self.lock_tokens();
            self.secrets.delete(&s.connection.token_key())?;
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

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::{BTreeMap, HashMap};

    use super::*;
    use crate::domain::profile::{FieldMap, Level, LinkMap, ProfileOrigin, PROFILE_FORMAT};
    use crate::domain::settings::Connection;
    use crate::domain::settings::{Target, Theme};
    use crate::domain::work_item::Snapshot;
    use crate::services::ports::AuthExchange;

    struct FakeSource;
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
            })
        }
    }
    impl ProjectSource for FakeSource {
        async fn list_projects(
            &self,
            _: &Connection,
            _: &dyn Authenticator,
        ) -> Result<Vec<ProjectInfo>, AppError> {
            Ok(vec![])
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
    fn profile() -> Profile {
        let f = |s: &str| s.to_string();
        Profile {
            format: PROFILE_FORMAT,
            id: String::new(),
            name: f("Test"),
            origin: ProfileOrigin::Preset { id: f("test") },
            process_template_id: String::new(),
            levels: vec![Level {
                name: f("Top"),
                types: vec![f("T")],
            }],
            types: vec![],
            hidden_types: vec![],
            hidden_states: vec![],
            links: LinkMap {
                parent: f("parent"),
                dependencies: vec![],
            },
            fields: FieldMap {
                id: f("id"),
                project: f("project"),
                title: f("title"),
                item_type: f("type"),
                state: f("state"),
                iteration: f("iteration"),
                tags: f("tags"),
                assignee: f("assignee"),
                priority: None,
                points: None,
                blocked_reason: None,
                external_owner: None,
                changed_date: None,
                state_change_date: None,
                closed_date: None,
                target_date: None,
                backlog_rank: None,
                area_path: None,
            },
            blocked_states: vec![],
            dependency_types: vec![],
        }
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
        AppService::new(FakeSource, FakeAuth, Fake(mem), Fake(mem), Presets)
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
        assert_eq!(snap.profile_source, Some(ProfileSource::CollectionDefault));
        assert_eq!(snap.profiles.len(), 1);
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
        let overlay = ProjectOverlay {
            wiql_filter: "[x] = 1".into(),
            ..ProjectOverlay::default()
        };
        let snap = app
            .save_profile(saved.clone(), Some(overlay.clone()), None)
            .unwrap();
        assert_eq!(snap.profiles.len(), 1);
        assert_eq!(snap.profile.unwrap().id, saved.id);
        assert_eq!(snap.settings.unwrap().active().unwrap().overlay, overlay);
        assert!(snap.data.is_none(), "the cache is dropped");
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
}
