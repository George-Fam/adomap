//! Read-only access to the process profiles the web extension shares in Azure DevOps extension
//! data (`src/ext/profileStore.ts` writes them), so a host without local profiles can use the
//! team's. Only `GET`s, through the `Transport` and so through `request::check_allowed`.
//!
//! Layout, at the default (collection) scope of the extension `PUBLISHER.EXTENSION`:
//!
//! - `PROFILES_COLLECTION`: one document per profile, its id the profile id, the profile under
//!   `profile`.
//! - `SETTINGS_COLLECTION` / `SETTINGS_DOC_ID`: `default_profile_id` and `process_defaults`.
//! - `PROJECTS_COLLECTION`: one document per project, its id the project GUID: `profile_id`
//!   (the pin), `process_template_id` and `overlay`.
//!
//! The extension data API is a preview API: its `api-version` needs `-preview.1`
//! (`data_api_version`). The caller builds a transport with that version.
use std::collections::BTreeMap;

use serde_json::Value;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::profile::Profile;
use crate::domain::settings::{encode_segment, is_valid_id, ProjectOverlay};

use super::transport::{Scope, Transport};

/// Publisher and extension id of the web extension (`extension/vss-extension.json`).
pub const PUBLISHER: &str = "GeorgeFam";
pub const EXTENSION: &str = "ado-map";
pub const PROFILES_COLLECTION: &str = "adomap-process-profiles";
pub const PROJECTS_COLLECTION: &str = "adomap-projects";
pub const SETTINGS_COLLECTION: &str = "adomap-settings";
pub const SETTINGS_DOC_ID: &str = "collection";

/// What the extension shares for one project: the collection defaults, the project's
/// document and every readable profile.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SharedProfiles {
    pub default_profile_id: Option<String>,
    /// Process template id (lowercase) to profile id.
    pub process_defaults: BTreeMap<String, String>,
    pub project: SharedProject,
    /// The readable profiles, each with its document id as `id`.
    pub profiles: Vec<Profile>,
    /// One line per profile document that could not be read (ignored).
    pub warnings: Vec<String>,
}

/// A project's document; all empty when it has none.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SharedProject {
    /// The profile pinned on the project.
    pub profile_id: Option<String>,
    /// Lowercase; empty when unknown.
    pub process_template_id: String,
    pub overlay: ProjectOverlay,
}

/// `{version}-preview.1` for the numeric part of `version` (`7.1` or `7.1-preview.2` give
/// `7.1-preview.1`).
pub fn data_api_version(version: &str) -> String {
    let numeric = version.trim().split('-').next().unwrap_or_default();
    format!("{numeric}-preview.1")
}

/// The resource (under the collection's `_apis/`) of a collection's documents, or of one.
pub fn document_resource(collection: &str, id: Option<&str>) -> String {
    let mut out = format!(
        "ExtensionManagement/InstalledExtensions/{PUBLISHER}/{EXTENSION}/Data/Scopes/Default/Current/Collections/{collection}/Documents"
    );
    if let Some(id) = id {
        out.push('/');
        out.push_str(&encode_segment(id));
    }
    out
}

/// The body, or `None` when the server says there is no such document or collection (404).
async fn get_optional<T: Transport>(
    transport: &T,
    resource: &str,
) -> Result<Option<Value>, AppError> {
    match transport.get(&Scope::Collection, resource, &[]).await {
        Ok(body) => serde_json::from_slice(&body).map(Some).map_err(|_| {
            AppError::new(
                ErrorCode::Unexpected,
                "The web extension's shared profiles are not valid JSON.",
            )
        }),
        Err(e) if e.code == ErrorCode::NotFound => Ok(None),
        Err(e) => Err(e),
    }
}

fn string(v: &Value) -> String {
    v.as_str().unwrap_or_default().to_string()
}

fn non_empty(v: &Value) -> Option<String> {
    v.as_str().filter(|s| !s.is_empty()).map(str::to_string)
}

/// `default_profile_id` and `process_defaults` of the settings document, as the extension
/// reads them (`defaultsOf`).
pub fn parse_defaults(doc: &Value) -> (Option<String>, BTreeMap<String, String>) {
    let mut defaults = BTreeMap::new();
    if let Some(map) = doc.get("process_defaults").and_then(Value::as_object) {
        for (template, id) in map {
            let template = template.trim().to_lowercase();
            if let Some(id) = non_empty(id).filter(|_| !template.is_empty()) {
                defaults.insert(template, id);
            }
        }
    }
    (doc.get("default_profile_id").and_then(non_empty), defaults)
}

/// A project document, as the extension reads it (`projectOf`).
pub fn parse_project(doc: &Value) -> SharedProject {
    let overlay = doc
        .get("overlay")
        .filter(|o| o.is_object())
        .map(|o| ProjectOverlay {
            wiql_filter: string(&o["wiql_filter"]),
            area_path: string(&o["area_path"]),
            hidden_types: strings(&o["hidden_types"]),
            hidden_states: strings(&o["hidden_states"]),
        })
        .unwrap_or_default();
    SharedProject {
        profile_id: doc.get("profile_id").and_then(non_empty),
        process_template_id: doc
            .get("process_template_id")
            .map(string)
            .unwrap_or_default()
            .trim()
            .to_lowercase(),
        overlay,
    }
}

fn strings(v: &Value) -> Vec<String> {
    v.as_array()
        .map(|a| {
            a.iter()
                .filter_map(|s| s.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

/// The documents of a list response: a bare array, or `{ "count": n, "value": [...] }`.
fn documents(body: &Value) -> &[Value] {
    body.as_array()
        .or_else(|| body.get("value").and_then(Value::as_array))
        .map(Vec::as_slice)
        .unwrap_or_default()
}

/// The profiles of the profile documents, each with its document id; a document that holds
/// no valid current-format profile (`Profile::validate`) is a warning.
pub fn parse_profiles(body: &Value) -> (Vec<Profile>, Vec<String>) {
    let mut profiles = Vec::new();
    let mut warnings = Vec::new();
    for doc in documents(body) {
        let id = string(&doc["id"]);
        let profile = is_valid_id(&id)
            .then(|| serde_json::from_value::<Profile>(doc["profile"].clone()).ok())
            .flatten()
            .map(|p| Profile {
                id: id.clone(),
                ..p
            })
            .filter(|p| p.validate().is_ok());
        match profile {
            Some(p) => profiles.push(p),
            None => {
                // The id comes from the server: only a short, plain form of it is shown.
                let shown: String = id
                    .chars()
                    .filter(|c| c.is_ascii_alphanumeric() || *c == '-')
                    .take(50)
                    .collect();
                warnings.push(format!(
                    "A shared profile ({shown}) could not be read and is ignored."
                ));
            }
        }
    }
    (profiles, warnings)
}

/// Reads the shared profiles, the collection defaults and the document of the project
/// `project_id` (its GUID): three `GET`s. A missing document or collection counts as empty.
pub async fn read_shared<T: Transport>(
    transport: &T,
    project_id: &str,
) -> Result<SharedProfiles, AppError> {
    let project_id = project_id.trim().to_ascii_lowercase();
    if !is_valid_id(&project_id) {
        return Err(AppError::new(
            ErrorCode::InvalidInput,
            "The project id does not name an extension data document.",
        ));
    }
    let settings = get_optional(
        transport,
        &document_resource(SETTINGS_COLLECTION, Some(SETTINGS_DOC_ID)),
    )
    .await?;
    let project = get_optional(
        transport,
        &document_resource(PROJECTS_COLLECTION, Some(&project_id)),
    )
    .await?;
    let profiles = get_optional(transport, &document_resource(PROFILES_COLLECTION, None)).await?;
    let (default_profile_id, process_defaults) =
        settings.as_ref().map(parse_defaults).unwrap_or_default();
    let (profiles, warnings) = profiles.as_ref().map(parse_profiles).unwrap_or_default();
    Ok(SharedProfiles {
        default_profile_id,
        process_defaults,
        project: project.as_ref().map(parse_project).unwrap_or_default(),
        profiles,
        warnings,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    use std::collections::HashMap;
    use std::sync::Mutex;

    use serde_json::json;

    use crate::azure_devops::transport::PostEndpoint;

    const PROJECT: &str = "00000000-0000-4000-8000-000000000001";
    const AGILE: &str = "5b1c0000-0000-4000-8000-0000000000a1";

    /// Serves `docs` by resource; anything else is `NotFound`. Records what was asked.
    struct Fake {
        docs: HashMap<String, Result<Value, ErrorCode>>,
        asked: Mutex<Vec<String>>,
    }

    impl Transport for Fake {
        async fn get(
            &self,
            scope: &Scope,
            resource: &str,
            query: &[(&str, &str)],
        ) -> Result<Vec<u8>, AppError> {
            assert_eq!(scope, &Scope::Collection);
            assert!(query.is_empty());
            self.asked.lock().unwrap().push(resource.to_string());
            match self.docs.get(resource) {
                Some(Ok(v)) => Ok(serde_json::to_vec(v).unwrap()),
                Some(Err(code)) => Err(AppError::new(*code, "synthetic failure")),
                None => Err(AppError::new(ErrorCode::NotFound, "not found")),
            }
        }

        async fn post(&self, _: PostEndpoint, _: &Value) -> Result<Vec<u8>, AppError> {
            panic!("extension data is read with GET only");
        }
    }

    fn fake(docs: Vec<(String, Result<Value, ErrorCode>)>) -> Fake {
        Fake {
            docs: docs.into_iter().collect(),
            asked: Mutex::new(Vec::new()),
        }
    }

    fn profile_doc(id: &str) -> Value {
        let mut p = serde_json::to_value(crate::presets::builtin().remove(0)).unwrap();
        p["id"] = json!("");
        json!({ "id": id, "format": 2, "profile": p, "saved_by": "Someone", "saved_at": 1, "__etag": 3 })
    }

    #[test]
    fn routes_and_api_version() {
        assert_eq!(
            document_resource(PROJECTS_COLLECTION, Some(PROJECT)),
            format!("ExtensionManagement/InstalledExtensions/GeorgeFam/ado-map/Data/Scopes/Default/Current/Collections/adomap-projects/Documents/{PROJECT}")
        );
        assert!(document_resource(PROFILES_COLLECTION, None)
            .ends_with("/Collections/adomap-process-profiles/Documents"));
        assert_eq!(data_api_version("7.1"), "7.1-preview.1");
        assert_eq!(data_api_version(" 7.0-preview.2 "), "7.0-preview.1");
        // Same extension as the manifest.
        let manifest: Value =
            serde_json::from_str(include_str!("../../../../extension/vss-extension.json")).unwrap();
        assert_eq!(manifest["publisher"], PUBLISHER);
        assert_eq!(manifest["id"], EXTENSION);
    }

    #[tokio::test]
    async fn reads_the_shared_documents_of_a_project() {
        let t = fake(vec![
            (
                document_resource(SETTINGS_COLLECTION, Some(SETTINGS_DOC_ID)),
                Ok(json!({
                    "id": "collection",
                    "default_profile_id": "team-default",
                    "process_defaults": { " 5B1C0000-0000-4000-8000-0000000000A1 ": "agile-team", "": "x", "other": "" },
                })),
            ),
            (
                document_resource(PROJECTS_COLLECTION, Some(PROJECT)),
                Ok(json!({
                    "id": PROJECT, "name": "Atlas", "profile_id": "pinned-one",
                    "process_template_id": AGILE.to_uppercase(),
                    "overlay": { "wiql_filter": "[System.Tags] CONTAINS 'x'", "area_path": "Atlas\\A", "hidden_types": ["Task"], "hidden_states": [] },
                })),
            ),
            (
                document_resource(PROFILES_COLLECTION, None),
                Ok(
                    json!({ "count": 3, "value": [profile_doc("agile-team"), profile_doc("Bad Id"), { "id": "broken", "profile": { "format": 1 } }] }),
                ),
            ),
        ]);
        let shared = read_shared(&t, &PROJECT.to_uppercase()).await.unwrap();
        assert_eq!(shared.default_profile_id.as_deref(), Some("team-default"));
        assert_eq!(
            shared.process_defaults,
            BTreeMap::from([(AGILE.to_string(), "agile-team".to_string())])
        );
        assert_eq!(shared.project.profile_id.as_deref(), Some("pinned-one"));
        assert_eq!(shared.project.process_template_id, AGILE);
        assert_eq!(shared.project.overlay.area_path, "Atlas\\A");
        assert_eq!(shared.project.overlay.hidden_types, ["Task"]);
        let ids: Vec<&str> = shared.profiles.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["agile-team"]);
        assert_eq!(shared.warnings.len(), 2);
        assert!(
            shared.warnings[0].contains("(BadId)"),
            "{:?}",
            shared.warnings
        );
        assert_eq!(t.asked.lock().unwrap().len(), 3);
        // A bare array is a list too.
        let (profiles, _) = parse_profiles(&json!([profile_doc("p1")]));
        assert_eq!(profiles[0].id, "p1");
    }

    #[tokio::test]
    async fn missing_documents_are_empty_and_other_failures_are_errors() {
        let shared = read_shared(&fake(Vec::new()), PROJECT).await.unwrap();
        assert_eq!(shared, SharedProfiles::default());
        let denied = fake(vec![(
            document_resource(SETTINGS_COLLECTION, Some(SETTINGS_DOC_ID)),
            Err(ErrorCode::Forbidden),
        )]);
        let err = read_shared(&denied, PROJECT).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Forbidden);
        assert!(read_shared(&fake(Vec::new()), "a/../b").await.is_err());
    }
}
