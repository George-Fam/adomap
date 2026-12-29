//! The extension data API is preview-only: its `api-version` needs `-preview.1` (`data_api_version`).
use std::collections::BTreeMap;

use serde_json::Value;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::migrate::profile_from_v1;
use crate::domain::profile::Profile;
use crate::domain::settings::{encode_segment, is_valid_id, PaceUnit, ProjectOverlay};

use super::transport::{Scope, Transport};

/// Publisher and extension id of the published web extension (`extension/vss-extension.json`).
pub const DEFAULT_PUBLISHER: &str = "GeorgeFam";
pub const DEFAULT_EXTENSION: &str = "ado-map";
pub const PROFILES_COLLECTION: &str = "adomap-process-profiles";
pub const PROJECTS_COLLECTION: &str = "adomap-projects";
pub const SETTINGS_COLLECTION: &str = "adomap-settings";
pub const SETTINGS_DOC_ID: &str = "collection";
pub const LEGACY_COLLECTION: &str = "adomap-profiles";
const LEGACY_PREFIX: &str = "profile-";
/// Id given to a project's pre-#83 profile (which has none), pinned on it for this read.
pub const LEGACY_PROFILE_ID: &str = "legacy-project-profile";

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SharedProfiles {
    pub default_profile_id: Option<String>,
    pub process_defaults: BTreeMap<String, String>,
    pub project: SharedProject,
    pub profiles: Vec<Profile>,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct SharedProject {
    pub profile_id: Option<String>,
    pub process_template_id: String,
    pub overlay: ProjectOverlay,
    pub team_units: BTreeMap<String, PaceUnit>,
}

/// The extension whose data is read: `publisher.id`, each segment 1 to 64 ASCII letters,
/// digits, `-` or `_`, so it is one path segment as it is.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtensionId {
    publisher: String,
    id: String,
}

impl Default for ExtensionId {
    fn default() -> Self {
        ExtensionId {
            publisher: DEFAULT_PUBLISHER.into(),
            id: DEFAULT_EXTENSION.into(),
        }
    }
}

impl ExtensionId {
    pub fn parse(text: &str) -> Result<Self, AppError> {
        let segment = |s: &str| {
            (1..=64).contains(&s.len())
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        };
        match text.trim().split_once('.') {
            Some((publisher, id)) if segment(publisher) && segment(id) => Ok(ExtensionId {
                publisher: publisher.into(),
                id: id.into(),
            }),
            _ => Err(AppError::new(
                ErrorCode::InvalidInput,
                "The extension must be given as <publisher>.<id>, e.g. GeorgeFam.ado-map.",
            )),
        }
    }
}

impl std::fmt::Display for ExtensionId {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}.{}", self.publisher, self.id)
    }
}

pub fn data_api_version(version: &str) -> String {
    let numeric = version.trim().split('-').next().unwrap_or_default();
    format!("{numeric}-preview.1")
}

pub fn document_resource(extension: &ExtensionId, collection: &str, id: Option<&str>) -> String {
    let mut out = format!(
        "ExtensionManagement/InstalledExtensions/{}/{}/Data/Scopes/Default/Current/Collections/{collection}/Documents",
        extension.publisher, extension.id
    );
    if let Some(id) = id {
        out.push('/');
        out.push_str(&encode_segment(id));
    }
    out
}

/// Seen on Azure DevOps Server 25H2: a missing collection of an installed extension is 404 with
/// the typeKey `DocumentCollectionDoesNotExistException` (a missing document likewise, with
/// `DocumentDoesNotExistException`), so empty here. An extension that is not installed under
/// that id is 500: an error here, which the caller explains. The transport keeps no typeKey, so
/// the same typeKey with another status would be an error too.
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

/// Matches the extension's `defaultsOf`.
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

/// An overlay, as the extension reads it (`overlayOf`).
fn overlay_of(doc: &Value) -> ProjectOverlay {
    doc.get("overlay")
        .filter(|o| o.is_object())
        .map(|o| ProjectOverlay {
            wiql_filter: string(&o["wiql_filter"]),
            area_path: string(&o["area_path"]),
            hidden_types: strings(&o["hidden_types"]),
            hidden_states: strings(&o["hidden_states"]),
        })
        .unwrap_or_default()
}

/// Matches the extension's `upgradeProfile`: a format-1 profile moves its WIQL filter to the overlay.
pub fn upgrade_profile(v: &Value) -> Option<(Profile, Option<ProjectOverlay>)> {
    let (profile, overlay) = if v.get("format").and_then(Value::as_u64) == Some(1) {
        let (p, o) = profile_from_v1(v).ok()?;
        (p, Some(o))
    } else {
        (serde_json::from_value::<Profile>(v.clone()).ok()?, None)
    };
    let check = Profile {
        id: String::new(),
        ..profile.clone()
    };
    check.validate().ok()?;
    Some((profile, overlay))
}

/// A project document, as the extension reads it (`projectOf`).
pub fn parse_project(doc: &Value) -> SharedProject {
    let overlay = overlay_of(doc);
    SharedProject {
        profile_id: doc.get("profile_id").and_then(non_empty),
        process_template_id: doc
            .get("process_template_id")
            .map(string)
            .unwrap_or_default()
            .trim()
            .to_lowercase(),
        overlay,
        team_units: team_units(&doc["team_units"]),
    }
}

fn team_units(v: &Value) -> BTreeMap<String, PaceUnit> {
    v.as_object()
        .map(|o| {
            o.iter()
                .filter_map(|(team, unit)| {
                    let unit = serde_json::from_value(unit.clone()).ok()?;
                    Some((team.clone(), unit))
                })
                .collect()
        })
        .unwrap_or_default()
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

/// Drops any v1 WIQL filter on shared profiles, matching the extension.
pub fn parse_profiles(body: &Value) -> (Vec<Profile>, Vec<String>) {
    let mut profiles = Vec::new();
    let mut warnings = Vec::new();
    for doc in documents(body) {
        let id = string(&doc["id"]);
        let profile = is_valid_id(&id)
            .then(|| upgrade_profile(&doc["profile"]))
            .flatten()
            .map(|(p, _)| Profile {
                id: id.clone(),
                ..p
            });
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

pub fn parse_legacy(doc: &Value) -> Option<(Profile, ProjectOverlay)> {
    let (profile, v1_overlay) = upgrade_profile(&doc["profile"])?;
    let profile = Profile {
        id: LEGACY_PROFILE_ID.to_string(),
        ..profile
    };
    Some((profile, v1_overlay.unwrap_or_else(|| overlay_of(doc))))
}

pub async fn read_shared<T: Transport>(
    transport: &T,
    extension: &ExtensionId,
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
        &document_resource(extension, SETTINGS_COLLECTION, Some(SETTINGS_DOC_ID)),
    )
    .await?;
    let project = get_optional(
        transport,
        &document_resource(extension, PROJECTS_COLLECTION, Some(&project_id)),
    )
    .await?;
    let profiles = get_optional(
        transport,
        &document_resource(extension, PROFILES_COLLECTION, None),
    )
    .await?;
    let (default_profile_id, process_defaults) =
        settings.as_ref().map(parse_defaults).unwrap_or_default();
    let (mut profiles, mut warnings) = profiles.as_ref().map(parse_profiles).unwrap_or_default();
    let mut shared_project = project.as_ref().map(parse_project).unwrap_or_default();
    if project.is_none() {
        let legacy_id = format!("{LEGACY_PREFIX}{project_id}");
        let legacy = get_optional(
            transport,
            &document_resource(extension, LEGACY_COLLECTION, Some(&legacy_id)),
        )
        .await?;
        match legacy.as_ref().map(parse_legacy) {
            Some(Some((profile, overlay))) => {
                profiles.retain(|p| p.id != LEGACY_PROFILE_ID);
                profiles.push(profile);
                shared_project.profile_id = Some(LEGACY_PROFILE_ID.to_string());
                shared_project.overlay = overlay;
            }
            Some(None) => warnings.push(
                "The old shared profile of this project could not be read and is ignored.".into(),
            ),
            None => {}
        }
    }
    Ok(SharedProfiles {
        default_profile_id,
        process_defaults,
        project: shared_project,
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

    fn ext() -> ExtensionId {
        ExtensionId::default()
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
            document_resource(&ext(), PROJECTS_COLLECTION, Some(PROJECT)),
            format!("ExtensionManagement/InstalledExtensions/GeorgeFam/ado-map/Data/Scopes/Default/Current/Collections/adomap-projects/Documents/{PROJECT}")
        );
        assert!(document_resource(&ext(), PROFILES_COLLECTION, None)
            .ends_with("/Collections/adomap-process-profiles/Documents"));
        assert_eq!(data_api_version("7.1"), "7.1-preview.1");
        assert_eq!(data_api_version(" 7.0-preview.2 "), "7.0-preview.1");
        let manifest: Value =
            serde_json::from_str(include_str!("../../../../extension/vss-extension.json")).unwrap();
        assert_eq!(manifest["publisher"], DEFAULT_PUBLISHER);
        assert_eq!(manifest["id"], DEFAULT_EXTENSION);
        let other = ExtensionId::parse(" Test_Pub.ado-map ").unwrap();
        assert_eq!(other.to_string(), "Test_Pub.ado-map");
        assert!(document_resource(&other, SETTINGS_COLLECTION, None)
            .starts_with("ExtensionManagement/InstalledExtensions/Test_Pub/ado-map/Data/"));
        for bad in [
            "", "ado-map", ".x", "x.", "a.b.c", "a/b.c", "a.b%2F", "a b.c", "a.ü",
        ] {
            assert!(ExtensionId::parse(bad).is_err(), "{bad}");
        }
    }

    #[tokio::test]
    async fn reads_the_shared_documents_of_a_project() {
        let t = fake(vec![
            (
                document_resource(&ext(), SETTINGS_COLLECTION, Some(SETTINGS_DOC_ID)),
                Ok(json!({
                    "id": "collection",
                    "default_profile_id": "team-default",
                    "process_defaults": { " 5B1C0000-0000-4000-8000-0000000000A1 ": "agile-team", "": "x", "other": "" },
                })),
            ),
            (
                document_resource(&ext(), PROJECTS_COLLECTION, Some(PROJECT)),
                Ok(json!({
                    "id": PROJECT, "name": "Atlas", "profile_id": "pinned-one",
                    "process_template_id": AGILE.to_uppercase(),
                    "overlay": { "wiql_filter": "[System.Tags] CONTAINS 'x'", "area_path": "Atlas\\A", "hidden_types": ["Task"], "hidden_states": [] },
                    "team_units": { "Team A": "count", "Team B": "hours" },
                })),
            ),
            (
                document_resource(&ext(), PROFILES_COLLECTION, None),
                Ok(
                    json!({ "count": 3, "value": [profile_doc("agile-team"), profile_doc("Bad Id"), { "id": "broken", "profile": { "format": 1 } }] }),
                ),
            ),
        ]);
        let shared = read_shared(&t, &ext(), &PROJECT.to_uppercase())
            .await
            .unwrap();
        assert_eq!(shared.default_profile_id.as_deref(), Some("team-default"));
        assert_eq!(
            shared.process_defaults,
            BTreeMap::from([(AGILE.to_string(), "agile-team".to_string())])
        );
        assert_eq!(shared.project.profile_id.as_deref(), Some("pinned-one"));
        assert_eq!(shared.project.process_template_id, AGILE);
        assert_eq!(shared.project.overlay.area_path, "Atlas\\A");
        assert_eq!(
            shared.project.team_units,
            BTreeMap::from([("Team A".to_string(), PaceUnit::Count)])
        );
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
        let mut doc = profile_doc("p1");
        let start = json!({ "types": [], "levels": [{ "name": "L", "types": [], "id": "Ex.L" }] });
        doc["profile"]["starting_point"] = start.clone();
        let (profiles, _) = parse_profiles(&json!([doc]));
        assert_eq!(profiles[0].id, "p1");
        let kept = serde_json::to_value(&profiles[0].starting_point).unwrap();
        assert_eq!(kept, start);
    }

    #[tokio::test]
    async fn missing_documents_are_empty_and_other_failures_are_errors() {
        let shared = read_shared(&fake(Vec::new()), &ext(), PROJECT)
            .await
            .unwrap();
        assert_eq!(shared, SharedProfiles::default());
        let denied = fake(vec![(
            document_resource(&ext(), SETTINGS_COLLECTION, Some(SETTINGS_DOC_ID)),
            Err(ErrorCode::Forbidden),
        )]);
        let err = read_shared(&denied, &ext(), PROJECT).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Forbidden);
        assert!(read_shared(&fake(Vec::new()), &ext(), "a/../b")
            .await
            .is_err());
    }

    fn v1_profile() -> Value {
        let mut p = serde_json::to_value(crate::presets::builtin().remove(0)).unwrap();
        let o = p.as_object_mut().unwrap();
        for k in ["id", "process_template_id"] {
            o.remove(k);
        }
        o.insert("format".into(), json!(1));
        o.insert("wiql_filter".into(), json!("[System.Tags] CONTAINS 'x'"));
        p
    }

    #[tokio::test]
    async fn format_1_profiles_and_the_pre_83_layout_are_read_as_the_extension_does() {
        let legacy_id = format!("profile-{PROJECT}");
        let t = fake(vec![
            (
                document_resource(&ext(), PROFILES_COLLECTION, None),
                Ok(json!([{ "id": "old-one", "profile": v1_profile() }])),
            ),
            (
                document_resource(&ext(), LEGACY_COLLECTION, Some(&legacy_id)),
                Ok(
                    json!({ "id": legacy_id, "profile": v1_profile(), "overlay": { "area_path": "ignored for format 1" } }),
                ),
            ),
        ]);
        let shared = read_shared(&t, &ext(), PROJECT).await.unwrap();
        let ids: Vec<&str> = shared.profiles.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["old-one", LEGACY_PROFILE_ID]);
        assert!(shared.profiles.iter().all(|p| p.format == 2));
        assert_eq!(
            shared.project.profile_id.as_deref(),
            Some(LEGACY_PROFILE_ID)
        );
        assert_eq!(
            shared.project.overlay.wiql_filter,
            "[System.Tags] CONTAINS 'x'"
        );
        assert_eq!(shared.project.overlay.area_path, "");
        assert!(shared.warnings.is_empty());
        let (_, overlay) = parse_legacy(
            &json!({ "profile": profile_doc("x")["profile"], "overlay": { "area_path": "A" } }),
        )
        .unwrap();
        assert_eq!(overlay.area_path, "A");
        let broken = fake(vec![(
            document_resource(&ext(), LEGACY_COLLECTION, Some(&legacy_id)),
            Ok(json!({ "profile": { "format": 1 } })),
        )]);
        let shared = read_shared(&broken, &ext(), PROJECT).await.unwrap();
        assert_eq!(shared.project.profile_id, None);
        assert_eq!(shared.warnings.len(), 1);
    }
}
