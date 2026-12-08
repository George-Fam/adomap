//! The entry points behind the `wasm-bindgen` exports, independent of the browser: JSON in,
//! JSON out, errors as the JSON of an `AppError`. Each calls the same core function as the
//! desktop app (`discovery::detect`, `fetch::fetch_all`, `presets::builtin`).
use adomap_core::azure_devops::{discovery, fetch};
use adomap_core::domain::error::{AppError, ErrorCode};
use adomap_core::domain::profile::Profile;
use adomap_core::domain::settings::Settings;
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

/// The core `Settings`. The auth kind is ignored: the browser transport always sends a Bearer
/// token from the host. An empty `api_version` becomes the default, as the desktop's
/// `save_settings` does, so the downward probe stays on.
fn settings(json: &str) -> Result<Settings, AppError> {
    let mut settings: Settings = parse(json, "The settings are not valid")?;
    if settings.api_version.trim().is_empty() {
        settings.api_version = Settings::default().api_version;
    }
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
        let settings = settings(settings_json)?;
        let transport = FetchTransport::new(&settings, backend, page)?;
        to_json(&discovery::detect(&transport, &settings, &presets::builtin(), now).await?)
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
        let settings = settings(settings_json)?;
        let profile: Profile = parse(profile_json, "The profile is not valid")?;
        let transport = FetchTransport::new(&settings, backend, page)?;
        to_json(&fetch::fetch_all(&transport, &settings, &profile).await?)
    }
    .await
    .map_err(|e| error_json(&e))
}

#[cfg(test)]
mod tests {
    use adomap_core::domain::work_item::Snapshot;

    use super::*;
    use crate::transport::tests::{block_on, settings as test_settings, FakeBackend, PAGE, TOKEN};

    fn settings_json() -> String {
        serde_json::to_string(&test_settings()).unwrap()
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
        let secret_like = r#"{"server_url": 1, "project": "synthetic0token0value"}"#;
        let err = error(&block_on(detect_profile(secret_like, &fake, PAGE, || 0)).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(!err.message.contains("synthetic0token0value"));
        let err = error(&block_on(fetch_snapshot(&settings_json(), "{", &fake, PAGE)).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        // No project: refused by the core before any request.
        let no_project = r#"{"server_url":"https://tfs.example.com","project":""}"#;
        let profile = serde_json::to_string(&presets::builtin()[0]).unwrap();
        let err = error(&block_on(fetch_snapshot(no_project, &profile, &fake, PAGE)).unwrap_err());
        assert_eq!(err.code, ErrorCode::InvalidInput);
        assert!(fake.sent().is_empty());
        // Empty api_version falls back to the default.
        assert_eq!(
            settings(r#"{"server_url":"x","project":"p","api_version":" "}"#)
                .unwrap()
                .api_version,
            "7.1"
        );
    }

    #[test]
    fn foreign_server_gets_no_token_and_no_request() {
        let fake = FakeBackend::default();
        let foreign = r#"{"server_url":"https://attacker.example.net","project":"P"}"#;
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
