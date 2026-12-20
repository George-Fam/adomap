//! The entry points behind the `wasm-bindgen` exports, independent of the browser: JSON in,
//! JSON out, errors as the JSON of an `AppError`. Each calls the same core function as the
//! desktop app (`discovery::detect`, `discovery::list_projects`, `discovery::list_teams`,
//! `fetch::fetch_teams`, `history::fetch_history`, `presets::builtin`, `profile_rules`,
//! `extension_data::upgrade_profile`).
use adomap_core::azure_devops::{discovery, extension_data, fetch, history};
use std::collections::BTreeSet;

use adomap_core::domain::dto::ProfileFill;
use adomap_core::domain::error::{AppError, ErrorCode};
use adomap_core::domain::history::{plan, HistoryRequest};
use adomap_core::domain::profile::Profile;
use adomap_core::domain::profile_rules::{
    fill_new_fields, filled_notice, needs_new_fields, tidy_declined,
};
use adomap_core::domain::settings::{ProjectOverlay, Settings, Target};
use adomap_core::presets;
use serde::de::DeserializeOwned;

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

/// A profile as the extension stored it (any version), read as `adomap-cli` reads it
/// (`extension_data::upgrade_profile`): serde defaults filled, a format-1 profile upgraded, then
/// checked (`Profile::validate`, the id aside); `declined_fields` tidied as a save does
/// (`tidy_declined`). Returns `{ "profile": Profile, "overlay":
/// ProjectOverlay | null }`, the overlay holding a format-1 profile's WIQL filter, or `null` if it
/// is no valid profile.
pub fn read_stored_profile(profile_json: &str) -> String {
    let read = serde_json::from_str::<serde_json::Value>(profile_json)
        .ok()
        .and_then(|v| extension_data::upgrade_profile(&v));
    match read {
        Some((mut profile, overlay)) => {
            tidy_declined(&mut profile);
            to_json(&serde_json::json!({ "profile": profile, "overlay": overlay }))
                .unwrap_or_else(|_| "null".to_string())
        }
        None => "null".to_string(),
    }
}

/// Checks a history request as `fetch_history` does (`domain::history::plan`: at most
/// `MAX_INSTANTS`, every instant well formed), without fetching: the extension's client calls it
/// when its cache answers the whole request. The error is the `AppError` JSON. `now`: Unix seconds.
pub fn check_history_request(request_json: &str, now: u64) -> Result<(), String> {
    parse::<HistoryRequest>(request_json, "The history request is not valid")
        .and_then(|r| plan(&r, now).map(|_| ()))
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
        to_json(&fetch::fetch_teams(&transport, &target, &profile, &overlay).await?)
    }
    .await
    .map_err(|e| error_json(&e))
}

/// Fills the new optional fields `profile_json` has unset (`profile_rules::fill_new_fields`), as
/// the desktop does on load; returns the `ProfileFill` JSON. `fields_json`: the project's field
/// references the extension kept for this process (a JSON array), or `null` to read them (one
/// `GET wit/fields`). Nothing is read while no new field is unset.
pub async fn fill_profile_fields<B: Backend>(
    settings_json: &str,
    profile_json: &str,
    fields_json: &str,
    backend: B,
    page: PageOrigin<'_>,
) -> Result<String, String> {
    async {
        let (target, _) = active_project(settings_json)?;
        let mut profile: Profile = parse(profile_json, "The profile is not valid")?;
        let known: Option<BTreeSet<String>> = parse(fields_json, "The field list is not valid")?;
        let presets = presets::builtin();
        if !needs_new_fields(&profile, &presets) {
            return to_json(&ProfileFill {
                profile: None,
                notice: None,
                fields: None,
            });
        }
        let names = match known {
            Some(names) => names,
            None => {
                let transport = FetchTransport::new(&target, backend, page)?;
                discovery::field_names(&transport).await?
            }
        };
        let filled = fill_new_fields(&mut profile, &presets, &names);
        let set = !filled.is_empty();
        to_json(&ProfileFill {
            profile: set.then_some(profile),
            notice: set.then(|| filled_notice(&filled)),
            fields: Some(names.into_iter().collect()),
        })
    }
    .await
    .map_err(|e| error_json(&e))
}

/// History snapshots of the active project with `profile`, for `request_json` (a
/// `HistoryRequest`); returns the `HistoryResult` JSON, the shape the desktop `history` command
/// returns. No cache here: the extension's client keeps the snapshots marked `past`.
/// `now`: Unix seconds.
pub async fn fetch_history<B: Backend>(
    settings_json: &str,
    profile_json: &str,
    request_json: &str,
    backend: B,
    page: PageOrigin<'_>,
    now: impl FnOnce() -> u64,
) -> Result<String, String> {
    async {
        let (target, overlay) = active_project(settings_json)?;
        let profile: Profile = parse(profile_json, "The profile is not valid")?;
        let request: HistoryRequest = parse(request_json, "The history request is not valid")?;
        let transport = FetchTransport::new(&target, backend, page)?;
        to_json(
            &history::fetch_history(&transport, &target, &profile, &overlay, &request, now())
                .await?,
        )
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
    fn check_history_request_applies_the_core_plan() {
        let ok =
            r#"{"instants":["2026-04-14T00:00:00Z","2026-04-14T00:00:00.500Z"],"iteration":null}"#;
        assert!(check_history_request(ok, 0).is_ok());
        let bad = r#"{"instants":["yesterday"],"iteration":null}"#;
        let err = error(&check_history_request(bad, 0).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        let many = vec!["2026-04-14T00:00:00Z"; adomap_core::domain::history::MAX_INSTANTS + 1];
        let many = serde_json::json!({ "instants": many, "iteration": null }).to_string();
        let err = error(&check_history_request(&many, 0).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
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
