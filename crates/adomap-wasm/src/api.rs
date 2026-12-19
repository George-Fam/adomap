//! The entry points behind the `wasm-bindgen` exports, independent of the browser: JSON in,
//! JSON out, errors as the JSON of an `AppError`. Each calls the same core function as the
//! desktop app (`discovery::detect`, `discovery::list_projects`, `discovery::list_teams`,
//! `fetch::fetch_all`, `presets::builtin`, `resolve_profile` and the rules of `profile_rules`).
use std::collections::BTreeMap;

use adomap_core::azure_devops::{discovery, fetch};
use adomap_core::domain::error::{AppError, ErrorCode};
use adomap_core::domain::profile::Profile;
use adomap_core::domain::profile_rules;
use adomap_core::domain::settings::{
    resolve_profile, ProfileSource, ProjectOverlay, Settings, Target,
};
use adomap_core::presets;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};

use crate::transport::{Backend, FetchTransport, PageOrigin};

/// The JSON of an `AppError` (`{ "code": ..., "message": ... }`).
pub fn error_json(err: &AppError) -> String {
    serde_json::to_string(err).unwrap_or_else(|_| {
        r#"{"code":"unexpected","message":"Could not encode the error."}"#.to_string()
    })
}

fn to_json<T: serde::Serialize>(value: &T) -> Result<String, AppError> {
    serde_json::to_string(value)
        .map_err(|_| AppError::new(ErrorCode::Unexpected, "Could not encode the result."))
}

/// Parses `json`. The error is `invalid` (e.g. "The settings are not valid") with the
/// position only, never the input text.
fn parse<T: DeserializeOwned>(json: &str, invalid: &str) -> Result<T, AppError> {
    serde_json::from_str(json).map_err(|e| {
        AppError::new(
            ErrorCode::InvalidInput,
            format!("{invalid} (line {}, column {}).", e.line(), e.column()),
        )
    })
}

/// The active project of the core `Settings`: where its requests go, and its overlay. The auth
/// kind is ignored: the browser transport always sends a Bearer token from the host. An empty
/// `api_version` becomes the default, as the desktop's `save_settings` does, so the downward
/// probe stays on.
fn active_project(json: &str) -> Result<(Target, ProjectOverlay), AppError> {
    let settings = parse_settings(json)?;
    let project = settings
        .active()
        .ok_or_else(|| AppError::new(ErrorCode::InvalidInput, "No project is set."))?;
    Ok((settings.target(project), project.overlay.clone()))
}

/// The collection of the core `Settings`, no project: for the project and team lists.
fn collection(json: &str) -> Result<Target, AppError> {
    Ok(Target::collection(&parse_settings(json)?.connection))
}

/// The core `Settings`, with an empty `api_version` set to the default.
fn parse_settings(json: &str) -> Result<Settings, AppError> {
    let mut settings: Settings = parse(json, "The settings are not valid")?;
    settings.connection.api_version = settings.connection.api_version_or_default();
    Ok(settings)
}

/// The built-in presets, as a JSON array of `Profile`.
pub fn list_presets() -> String {
    to_json(&presets::builtin()).unwrap_or_else(|_| "[]".to_string())
}

/// Checks a profile before the extension saves it, with the same rule as the desktop's
/// `save_profile` (`Profile::validate`). The error is the `AppError` JSON.
pub fn validate_profile(profile_json: &str) -> Result<(), String> {
    parse::<Profile>(profile_json, "The profile is not valid")
        .and_then(|p| p.validate())
        .map_err(|e| error_json(&e))
}

/// Detects the process; returns the `Detection` JSON (profile and notes), the shape the
/// desktop `detect_profile` command returns. `now`: Unix seconds.
pub async fn detect_profile<B: Backend>(
    settings_json: &str,
    backend: B,
    page: PageOrigin<'_>,
    now: impl FnOnce() -> u64,
) -> Result<String, String> {
    async {
        let (target, _) = active_project(settings_json)?;
        let transport = FetchTransport::new(&target, backend, page)?;
        to_json(&discovery::detect(&transport, &target, &presets::builtin(), now).await?)
    }
    .await
    .map_err(|e| error_json(&e))
}

/// Fetches with `profile`; returns the `Snapshot` JSON.
pub async fn fetch_snapshot<B: Backend>(
    settings_json: &str,
    profile_json: &str,
    backend: B,
    page: PageOrigin<'_>,
) -> Result<String, String> {
    async {
        let (target, overlay) = active_project(settings_json)?;
        let profile: Profile = parse(profile_json, "The profile is not valid")?;
        let transport = FetchTransport::new(&target, backend, page)?;
        to_json(&fetch::fetch_all(&transport, &target, &profile, &overlay).await?)
    }
    .await
    .map_err(|e| error_json(&e))
}

/// The projects of the collection of `settings_json`; returns a JSON array of `ProjectInfo`,
/// the shape the desktop `list_projects` command returns.
pub async fn list_projects<B: Backend>(
    settings_json: &str,
    backend: B,
    page: PageOrigin<'_>,
) -> Result<String, String> {
    async {
        let target = collection(settings_json)?;
        let transport = FetchTransport::new(&target, backend, page)?;
        to_json(&discovery::list_projects(&transport).await?)
    }
    .await
    .map_err(|e| error_json(&e))
}

/// The teams of project `project_id` of the collection of `settings_json`; returns a JSON
/// array of `TeamInfo`, the shape the desktop `list_teams` command returns.
pub async fn list_teams<B: Backend>(
    settings_json: &str,
    project_id: &str,
    backend: B,
    page: PageOrigin<'_>,
) -> Result<String, String> {
    async {
        let target = collection(settings_json)?;
        let transport = FetchTransport::new(&target, backend, page)?;
        to_json(&discovery::list_teams(&transport, project_id).await?)
    }
    .await
    .map_err(|e| error_json(&e))
}

/// Which profile ids name a saved profile, for the profile rules: `ids`, or any id when `any`
/// (the extension after re-reading a document that may name profiles made since it read them).
#[derive(Deserialize)]
struct Saved {
    ids: Vec<String>,
    #[serde(default)]
    any: bool,
}

impl Saved {
    fn parse(json: &str) -> Result<Self, AppError> {
        parse(json, "The list of saved profiles is not valid")
    }

    fn has(&self, id: &str) -> bool {
        self.any || self.ids.iter().any(|x| x == id)
    }
}

/// The settings and the saved profiles a profile rule reads. Of the settings, only the projects
/// and the defaults are used.
fn rule_input(settings_json: &str, saved_json: &str) -> Result<(Settings, Saved), AppError> {
    Ok((
        parse(settings_json, "The settings are not valid")?,
        Saved::parse(saved_json)?,
    ))
}

/// `resolve_profile` of one project.
#[derive(Serialize)]
struct ResolvedJson {
    profile_id: String,
    source: ProfileSource,
}

/// The profile each project of `settings_json` uses (`resolve_profile`): a JSON array, in the
/// order of the projects, of `{ profile_id, source }` or `null`.
pub fn resolve_profiles(settings_json: &str, saved_json: &str) -> Result<String, String> {
    let run = || {
        let (settings, saved) = rule_input(settings_json, saved_json)?;
        let resolved: Vec<Option<ResolvedJson>> = settings
            .projects
            .iter()
            .map(|p| {
                resolve_profile(&settings, p, |id| saved.has(id)).map(|r| ResolvedJson {
                    profile_id: r.profile_id,
                    source: r.source,
                })
            })
            .collect();
        to_json(&resolved)
    };
    run().map_err(|e| error_json(&e))
}

#[derive(Serialize)]
struct SaveJson {
    pin: bool,
    process_template_id: String,
}

/// What saving `profile_json` for the project `project_id` decides (`profile_rules::prepare_save`):
/// `{ pin, process_template_id }`, the latter the profile's after the rule.
pub fn prepare_save(
    settings_json: &str,
    project_id: &str,
    profile_json: &str,
    saved_json: &str,
) -> Result<String, String> {
    let run = || {
        let (settings, saved) = rule_input(settings_json, saved_json)?;
        let mut profile: Profile = parse(profile_json, "The profile is not valid")?;
        let project = settings
            .projects
            .iter()
            .find(|p| p.id == project_id)
            .ok_or_else(|| {
                AppError::new(ErrorCode::InvalidInput, "This project is not tracked.")
            })?;
        let pin = profile_rules::prepare_save(&settings, project, &mut profile, |id| saved.has(id));
        to_json(&SaveJson {
            pin,
            process_template_id: profile.process_template_id,
        })
    };
    run().map_err(|e| error_json(&e))
}

#[derive(Serialize)]
struct DefaultsJson {
    default_profile_id: Option<String>,
    process_defaults: BTreeMap<String, String>,
}

/// The defaults of `settings_json` after `profile_id` was saved for the process `template`
/// (`profile_rules::fill_defaults`): `{ default_profile_id, process_defaults }`, or `null` when
/// nothing changes.
pub fn fill_defaults(
    settings_json: &str,
    profile_id: &str,
    template: &str,
    saved_json: &str,
) -> Result<String, String> {
    let run = || {
        let (mut settings, saved) = rule_input(settings_json, saved_json)?;
        if !profile_rules::fill_defaults(&mut settings, profile_id, template, |id| saved.has(id)) {
            return Ok("null".to_string());
        }
        to_json(&DefaultsJson {
            default_profile_id: settings.default_profile_id,
            process_defaults: settings.process_defaults,
        })
    };
    run().map_err(|e| error_json(&e))
}

#[derive(Serialize)]
struct AdoptedJson {
    id: String,
    process_template_id: String,
}

#[derive(Serialize)]
struct AdoptJson {
    process_defaults: BTreeMap<String, String>,
    adopted: Vec<AdoptedJson>,
}

/// The profiles of `profiles_json` (a `Profile` array) that take the process of a project of
/// `settings_json`, and the process defaults after that (`profile_rules::adopt_profiles`, no
/// project migrated from 0.3): `{ process_defaults, adopted: [{ id, process_template_id }] }`.
pub fn adopt_profiles(
    settings_json: &str,
    profiles_json: &str,
    saved_json: &str,
) -> Result<String, String> {
    let run = || {
        let (mut settings, saved) = rule_input(settings_json, saved_json)?;
        let profiles: Vec<Profile> = parse(profiles_json, "The profiles are not valid")?;
        let adopted =
            profile_rules::adopt_profiles(&mut settings, &profiles, &[], |id| saved.has(id));
        to_json(&AdoptJson {
            process_defaults: settings.process_defaults,
            adopted: adopted
                .into_iter()
                .map(|p| AdoptedJson {
                    id: p.id,
                    process_template_id: p.process_template_id,
                })
                .collect(),
        })
    };
    run().map_err(|e| error_json(&e))
}

/// Refuses to delete `profile_id` when a project of `settings_json` uses it or it is a default
/// (`profile_rules::check_delete`). The error is the `AppError` JSON.
pub fn check_delete(settings_json: &str, profile_id: &str, saved_json: &str) -> Result<(), String> {
    rule_input(settings_json, saved_json)
        .and_then(|(settings, saved)| {
            profile_rules::check_delete(&settings, profile_id, |id| saved.has(id))
        })
        .map_err(|e| error_json(&e))
}

#[cfg(test)]
mod tests {
    use adomap_core::domain::work_item::Snapshot;

    use super::*;
    use crate::transport::tests::{block_on, target, FakeBackend, PAGE, TOKEN};

    /// `Settings` JSON as the extension builds it: one project, active, at `server_url`.
    fn settings_at(server_url: &str, project: &str, api_version: &str) -> String {
        let t = target();
        serde_json::json!({
            "format": 2,
            "connection": {
                "server_url": server_url,
                "collection": t.connection.collection,
                "api_version": api_version,
            },
            "projects": [{ "id": "p1", "name": project }],
            "active_project": "p1",
        })
        .to_string()
    }

    fn settings_json() -> String {
        let t = target();
        settings_at(&t.connection.server_url, &t.project, "7.1")
    }

    fn error(json: &str) -> AppError {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn presets_round_trip() {
        let presets: Vec<Profile> = serde_json::from_str(&list_presets()).unwrap();
        assert_eq!(presets, presets::builtin());
    }

    #[test]
    fn validate_profile_applies_the_core_rule() {
        let mut p = presets::builtin()[0].clone();
        assert!(validate_profile(&serde_json::to_string(&p).unwrap()).is_ok());
        p.levels.clear();
        let err = error(&validate_profile(&serde_json::to_string(&p).unwrap()).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        let err = error(&validate_profile(r#"{"name":"synthetic0token0value"}"#).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(!err.message.contains("synthetic0token0value"));
    }

    #[test]
    fn invalid_input_is_rejected_as_app_error_json_without_echo() {
        let fake = FakeBackend::default();
        let secret_like = r#"{"format":2,"connection":{"server_url":1},"projects":[{"id":"synthetic0token0value"}]}"#;
        let err = error(&block_on(detect_profile(secret_like, &fake, PAGE, || 0)).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(!err.message.contains("synthetic0token0value"));
        let err = error(&block_on(fetch_snapshot(&settings_json(), "{", &fake, PAGE)).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        // No active project: refused before any request.
        let no_project = r#"{"format":2,"connection":{"server_url":"https://tfs.example.com"}}"#;
        let profile = serde_json::to_string(&presets::builtin()[0]).unwrap();
        let err = error(&block_on(fetch_snapshot(no_project, &profile, &fake, PAGE)).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(fake.sent().is_empty());
        // Empty api_version falls back to the default.
        assert_eq!(
            active_project(&settings_at("x", "p", " "))
                .unwrap()
                .0
                .connection
                .api_version,
            "7.1"
        );
    }

    #[test]
    fn foreign_server_gets_no_token_and_no_request() {
        let fake = FakeBackend::default();
        let foreign = &settings_at("https://attacker.example.net", "P", "7.1");
        let profile = serde_json::to_string(&presets::builtin()[0]).unwrap();
        let errors = [
            block_on(detect_profile(foreign, &fake, PAGE, || 0)).unwrap_err(),
            block_on(fetch_snapshot(foreign, &profile, &fake, PAGE)).unwrap_err(),
        ];
        for err in errors {
            assert_eq!(error(&err).code, ErrorCode::Blocked);
        }
        assert_eq!(*fake.tokens.lock().unwrap(), 0);
        assert!(fake.sent().is_empty());
    }

    #[test]
    fn fetch_snapshot_runs_the_core_fetch() {
        let fake = FakeBackend {
            route: Some(|method, url| {
                let body = if url.contains("/wit/wiql") {
                    r#"{"workItems":[]}"#
                } else if url.contains("classificationnodes") {
                    r#"{"name":"P","path":"\\P\\Iteration","children":[]}"#
                } else {
                    "{}"
                };
                assert!(method == "GET" || method == "POST");
                (200, body.to_string())
            }),
            ..FakeBackend::default()
        };
        let profile = serde_json::to_string(&presets::builtin()[0]).unwrap();
        let json = block_on(fetch_snapshot(&settings_json(), &profile, &fake, PAGE)).unwrap();
        let snapshot: Snapshot = serde_json::from_str(&json).unwrap();
        assert!(snapshot.items.is_empty());
        assert!(fake
            .sent()
            .iter()
            .any(|s| s.url.contains("/_apis/wit/wiql?")));
    }

    #[test]
    fn errors_from_the_server_carry_no_token() {
        let fake = FakeBackend {
            route: Some(|_, _| {
                (
                    400,
                    format!(r#"{{"message":"bad token {TOKEN} in Bearer {TOKEN}"}}"#),
                )
            }),
            ..FakeBackend::default()
        };
        let err = block_on(detect_profile(&settings_json(), &fake, PAGE, || 0)).unwrap_err();
        assert!(!err.contains(TOKEN), "{err}");
        assert_eq!(error(&err).code, ErrorCode::Unexpected);
    }
}
