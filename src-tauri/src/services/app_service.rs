//! Use cases. Depends only on the ports, never on a concrete adapter.
use std::time::{SystemTime, UNIX_EPOCH};

use crate::domain::cache::Cache;
use crate::domain::dto::{AppSnapshot, Refreshed, SettingsForm};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::{Detection, Profile, PROFILE_FORMAT};
use crate::domain::settings::{validate_segment, validate_server_url, AuthKind, Settings};
use crate::services::ports::{
    AuthFactory, Authenticator, CacheStore, PresetCatalog, ProcessSource, ProfileStore,
    SecretStore, SettingsStore, WorkItemSource,
};

/// `S`: server (items and process). `A`: authenticators. `K`: keyring.
/// `F`: files (settings, profile, cache). `Q`: built-in presets.
pub struct AppService<S, A, K, F, Q> {
    source: S,
    auth: A,
    secrets: K,
    files: F,
    presets: Q,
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

impl<S, A, K, F, Q> AppService<S, A, K, F, Q>
where
    S: WorkItemSource + ProcessSource,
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
        }
    }

    fn settings(&self) -> Result<Settings, AppError> {
        SettingsStore::load(&self.files).ok_or_else(|| invalid("Settings are not configured yet."))
    }

    /// The authenticator for the saved settings. A PAT must be stored; Windows auth needs none.
    fn authenticator(&self, settings: &Settings) -> Result<Box<dyn Authenticator>, AppError> {
        let token = match settings.auth {
            AuthKind::Pat => Some(self.secrets.get(&settings.server_url)?.ok_or_else(|| {
                AppError::new(ErrorCode::NoToken, "No access token saved for this server.")
            })?),
            AuthKind::Windows => None,
        };
        self.auth.authenticator(settings, token)
    }

    /// What the page shows at startup: settings, token presence, profile, and the cache if it
    /// matches the settings.
    pub fn load_state(&self) -> AppSnapshot {
        let settings = SettingsStore::load(&self.files);
        let has_token = settings
            .as_ref()
            .is_some_and(|s| matches!(self.secrets.get(&s.server_url), Ok(Some(_))));
        let cache = CacheStore::load(&self.files).filter(|c| {
            settings.as_ref().is_some_and(|s| {
                c.server_url == s.server_url
                    && c.collection == s.collection
                    && c.project == s.project
            })
        });
        AppSnapshot {
            settings,
            has_token,
            profile: ProfileStore::load(&self.files),
            fetched_at: cache.as_ref().map(|c| c.fetched_at),
            data: cache.map(|c| c.data),
        }
    }

    /// Fetches with the saved profile. Never detects.
    pub async fn refresh(&self) -> Result<Refreshed, AppError> {
        let settings = self.settings()?;
        let profile = ProfileStore::load(&self.files).ok_or_else(|| {
            AppError::new(
                ErrorCode::NoProfile,
                "No process profile yet: detect it or load a preset.",
            )
        })?;
        let auth = self.authenticator(&settings)?;
        let data = self
            .source
            .fetch_all(&settings, &profile, auth.as_ref())
            .await?;
        let fetched_at = now();
        CacheStore::save(
            &self.files,
            &Cache {
                server_url: settings.server_url,
                collection: settings.collection,
                project: settings.project,
                fetched_at,
                data: data.clone(),
            },
        )?;
        Ok(Refreshed { data, fetched_at })
    }

    /// Detects the server's process. The result is for review; it is not saved.
    pub async fn detect_profile(&self) -> Result<Detection, AppError> {
        let settings = self.settings()?;
        let auth = self.authenticator(&settings)?;
        let presets = self.presets.presets();
        self.source.detect(&settings, auth.as_ref(), &presets).await
    }

    /// Saves a profile (detected, preset or edited). The cache was drawn with the old one, so
    /// it is dropped.
    pub fn save_profile(&self, profile: Profile) -> Result<AppSnapshot, AppError> {
        if profile.format != PROFILE_FORMAT {
            return Err(invalid(format!(
                "Unsupported profile format {} (this version reads {PROFILE_FORMAT}).",
                profile.format
            )));
        }
        if profile.levels.is_empty() {
            return Err(invalid("A profile needs at least one level."));
        }
        ProfileStore::save(&self.files, &profile)?;
        CacheStore::clear(&self.files);
        Ok(self.load_state())
    }

    pub fn list_presets(&self) -> Vec<Profile> {
        self.presets.presets()
    }

    pub fn save_settings(&self, form: SettingsForm) -> Result<AppSnapshot, AppError> {
        let settings = Settings {
            server_url: validate_server_url(&form.server_url, form.allow_http).map_err(invalid)?,
            collection: validate_segment(&form.collection, "collection").map_err(invalid)?,
            project: validate_segment(&form.project, "project").map_err(invalid)?,
            auth: form.auth,
            // An empty version would switch off the downward probe: use the default instead.
            api_version: match form.api_version.trim() {
                "" => Settings::default().api_version,
                v => v.to_string(),
            },
            allow_http: form.allow_http,
            ca_cert_path: form.ca_cert_path.trim().to_string(),
            theme: form.theme,
        };
        // A blank token (empty or only whitespace) keeps the stored one.
        let token = form.token.trim();
        if !token.is_empty() {
            self.secrets.set(&settings.server_url, token)?;
        }
        SettingsStore::save(&self.files, &settings)?;
        Ok(self.load_state())
    }

    pub fn clear_token(&self) -> Result<AppSnapshot, AppError> {
        if let Some(s) = SettingsStore::load(&self.files) {
            self.secrets.delete(&s.server_url)?;
        }
        Ok(self.load_state())
    }

    /// Browser URL of a work item, built from settings (never from server-supplied text).
    pub fn item_url(&self, id: u32) -> Result<String, AppError> {
        Ok(self.settings()?.item_url(id))
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::collections::HashMap;

    use super::*;
    use crate::domain::profile::{FieldMap, Level, LinkMap, ProfileOrigin};
    use crate::domain::secret::Secret;
    use crate::domain::settings::{AuthKind, Theme};
    use crate::domain::work_item::Snapshot;
    use crate::services::ports::AuthExchange;

    struct FakeSource;
    impl WorkItemSource for FakeSource {
        async fn fetch_all(
            &self,
            _: &Settings,
            _: &Profile,
            _: &dyn Authenticator,
        ) -> Result<Snapshot, AppError> {
            Ok(Snapshot::default())
        }
    }
    impl ProcessSource for FakeSource {
        async fn detect(
            &self,
            _: &Settings,
            _: &dyn Authenticator,
            presets: &[Profile],
        ) -> Result<Detection, AppError> {
            Ok(Detection {
                profile: presets[0].clone(),
                notes: vec![],
            })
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
            _: &Settings,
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
            name: f("Test"),
            origin: ProfileOrigin::Preset { id: f("test") },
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
            },
            blocked_states: vec![],
            dependency_types: vec![],
            wiql_filter: String::new(),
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
        profile: RefCell<Option<Profile>>,
        cache: RefCell<Option<Cache>>,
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
        fn load(&self) -> Option<Profile> {
            self.0.profile.borrow().clone()
        }
        fn save(&self, p: &Profile) -> Result<(), AppError> {
            *self.0.profile.borrow_mut() = Some(p.clone());
            Ok(())
        }
    }
    impl CacheStore for Fake<'_> {
        fn load(&self) -> Option<Cache> {
            self.0.cache.borrow().clone()
        }
        fn save(&self, c: &Cache) -> Result<(), AppError> {
            *self.0.cache.borrow_mut() = Some(c.clone());
            Ok(())
        }
        fn clear(&self) {
            *self.0.cache.borrow_mut() = None;
        }
    }

    type TestApp<'a> = AppService<FakeSource, FakeAuth, Fake<'a>, Fake<'a>, Presets>;
    fn app(mem: &Mem) -> TestApp<'_> {
        AppService::new(FakeSource, FakeAuth, Fake(mem), Fake(mem), Presets)
    }

    fn form(token: &str) -> SettingsForm {
        SettingsForm {
            server_url: "https://tfs.example.com/tfs/".into(),
            collection: "DefaultCollection".into(),
            project: "Demo".into(),
            auth: AuthKind::Pat,
            api_version: "7.1".into(),
            allow_http: false,
            ca_cert_path: String::new(),
            theme: Theme::System,
            token: token.into(),
        }
    }

    #[tokio::test]
    async fn save_detect_then_refresh_fills_the_cache() {
        let mem = Mem::default();
        let app = app(&mem);
        assert!(app.load_state().settings.is_none());
        let snap = app.save_settings(form("secret")).unwrap();
        assert!(snap.has_token && snap.data.is_none() && snap.profile.is_none());
        assert_eq!(
            snap.settings.unwrap().server_url,
            "https://tfs.example.com/tfs"
        );
        let detected = app.detect_profile().await.unwrap();
        assert!(app
            .save_profile(detected.profile)
            .unwrap()
            .profile
            .is_some());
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
        app.save_profile(profile()).unwrap();
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::NoToken);
        app.save_settings(form("secret")).unwrap();
        *mem.profile.borrow_mut() = None;
        assert_eq!(app.refresh().await.unwrap_err().code, ErrorCode::NoProfile);
        app.save_profile(profile()).unwrap();
        app.refresh().await.unwrap();
        let mut other = form("");
        other.project = "Other".into();
        assert!(app.save_settings(other).unwrap().data.is_none());
    }

    #[test]
    fn item_url_encodes_collection_and_project() {
        let mem = Mem::default();
        let app = app(&mem);
        let mut f = form("");
        f.collection = "My Coll".into();
        f.project = "Atlas & Co".into();
        app.save_settings(f).unwrap();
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
        bad.server_url = "http://tfs.example.com".into();
        assert_eq!(
            app.save_settings(bad).unwrap_err().code,
            ErrorCode::InvalidInput
        );
        let mut old = profile();
        old.format = PROFILE_FORMAT + 1;
        assert_eq!(
            app.save_profile(old).unwrap_err().code,
            ErrorCode::InvalidInput
        );
    }
}
