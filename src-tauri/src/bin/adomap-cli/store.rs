//! The app's file store, seen with another project active, so the use cases (which work on the
//! active project) serve the project chosen with `--project` without changing which project the
//! app shows.
use std::sync::Mutex;

use adomap_lib::domain::cache::Cache;
use adomap_lib::domain::error::AppError;
use adomap_lib::domain::profile::Profile;
use adomap_lib::domain::settings::Settings;
use adomap_lib::infra::file_store::FileStore;
use adomap_lib::services::ports::{CacheStore, ProfileStore, SettingsStore};

/// `FileStore` with `active_project` replaced, on load, by the selected project's id.
///
/// On save (a refresh may learn the project's GUID and process and save the settings), the
/// `active_project` on disk is kept, unless it was the selected project, whose id may just have
/// changed from provisional to the GUID; the selection follows that change. Profiles and caches
/// pass through.
pub struct SelectedProject {
    files: FileStore,
    /// Id of the selected project; `None` keeps the app's active project.
    selected: Mutex<Option<String>>,
}

impl SelectedProject {
    pub fn new(files: FileStore, selected: Option<String>) -> Self {
        SelectedProject {
            files,
            selected: Mutex::new(selected),
        }
    }

    fn selected(&self) -> std::sync::MutexGuard<'_, Option<String>> {
        self.selected
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

impl SettingsStore for SelectedProject {
    fn load(&self) -> Option<Settings> {
        let mut settings = SettingsStore::load(&self.files)?;
        if let Some(id) = self.selected().as_ref() {
            // Even if the project is gone (removed in the app meanwhile): then no project is
            // active and the use case says so, instead of serving another project.
            settings.active_project = Some(id.clone());
        }
        Some(settings)
    }

    fn save(&self, settings: &Settings) -> Result<(), AppError> {
        let mut selected = self.selected();
        let Some(id) = selected.as_mut() else {
            return SettingsStore::save(&self.files, settings);
        };
        let on_disk = SettingsStore::load(&self.files).and_then(|s| s.active_project);
        let mut out = settings.clone();
        if on_disk.as_ref() != Some(id) {
            out.active_project = on_disk;
        }
        if let Some(new_id) = &settings.active_project {
            id.clone_from(new_id);
        }
        SettingsStore::save(&self.files, &out)
    }
}

impl ProfileStore for SelectedProject {
    fn list(&self) -> Vec<Profile> {
        ProfileStore::list(&self.files)
    }
    fn load(&self, id: &str) -> Option<Profile> {
        ProfileStore::load(&self.files, id)
    }
    fn save(&self, profile: &Profile) -> Result<(), AppError> {
        ProfileStore::save(&self.files, profile)
    }
    fn delete(&self, id: &str) -> Result<(), AppError> {
        ProfileStore::delete(&self.files, id)
    }
}

impl CacheStore for SelectedProject {
    fn load(&self, project_id: &str) -> Option<Cache> {
        CacheStore::load(&self.files, project_id)
    }
    fn save(&self, project_id: &str, cache: &Cache) -> Result<(), AppError> {
        CacheStore::save(&self.files, project_id, cache)
    }
    fn clear(&self, project_id: &str) {
        CacheStore::clear(&self.files, project_id)
    }
}
