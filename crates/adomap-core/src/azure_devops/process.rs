//! Reads an inherited process by itself, without a project.
use std::collections::BTreeSet;

use futures_util::future;

use crate::domain::error::{AppError, ErrorCode};
use crate::domain::process::{ProcessShape, ProcessState, ProcessType};
use crate::domain::profile::Level;

use super::discovery::{get_json, parse_category, recoverable, soft};
use super::transport::{Scope, Transport};
use super::wire;

#[derive(Debug, Clone, PartialEq)]
pub enum ProcessRead {
    /// Without `dependencies` and `fields`: only a project shows them.
    Shape(ProcessShape),
    /// The server answered, but not with a process: read it through a project instead. The
    /// message says why.
    NotAvailable(AppError),
}

/// `process_id`: as in `ProjectInfo`, empty when it is not known. `Err`: sign-in, network
/// and TLS errors, which reading through a project would meet too.
pub async fn read_process<T: Transport>(
    transport: &T,
    process_id: &str,
) -> Result<ProcessRead, AppError> {
    // Becomes part of the address: nothing but a GUID is sent, not even encoded.
    let Some(process_id) = guid(process_id) else {
        let message = if process_id.trim().is_empty() {
            "Azure DevOps gives no id for the process of this project."
        } else {
            "The id of the process is not a GUID."
        };
        return Ok(ProcessRead::NotAvailable(AppError::new(
            ErrorCode::NotFound,
            message,
        )));
    };
    Ok(match soft(read(transport, &process_id)).await? {
        Ok(shape) => ProcessRead::Shape(shape),
        Err(e) => ProcessRead::NotAvailable(AppError::new(
            e.code,
            format!("The process could not be read by itself: {}", e.message),
        )),
    })
}

/// In the usual form, in lower case. `None`: not a GUID, or the zero one, which names nothing.
/// Some answers have it without dashes.
pub(super) fn guid(id: &str) -> Option<String> {
    let id = id.trim().to_ascii_lowercase();
    let dashes = [8, 13, 18, 23];
    let dashed = id.len() == 36 && dashes.iter().all(|&i| id.as_bytes()[i] == b'-');
    let hex = if dashed { id.replace('-', "") } else { id };
    if hex.len() != 32
        || !hex.bytes().all(|b| b.is_ascii_hexdigit())
        || hex.bytes().all(|b| b == b'0')
    {
        return None;
    }
    let (a, b, c, d, e) = (
        &hex[..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..],
    );
    Some(format!("{a}-{b}-{c}-{d}-{e}"))
}

async fn read<T: Transport>(transport: &T, process_id: &str) -> Result<ProcessShape, AppError> {
    // The first request settles the `api-version` for the whole transport. Older servers have
    // the process routes only in preview, so a route that all versions have goes first.
    let _: wire::List<wire::Project> =
        get_json(transport, &Scope::Collection, "projects", &[("$top", "1")]).await?;

    let process = format!("work/processes/{process_id}");
    let types_resource = format!("{process}/workitemtypes");
    let behaviors_resource = format!("{process}/behaviors");
    let (types, behaviors) = future::join(
        get_json::<wire::List<wire::ProcessWorkItemType>, _>(
            transport,
            &Scope::Collection,
            &types_resource,
            &[("$expand", "states,behaviors")],
        ),
        get_json::<wire::List<wire::Behavior>, _>(
            transport,
            &Scope::Collection,
            &behaviors_resource,
            &[],
        ),
    )
    .await;
    // Check both results for sign-in, network and TLS errors before falling back.
    let failed = [types.as_ref().err(), behaviors.as_ref().err()];
    if let Some(e) = failed.into_iter().flatten().find(|e| !recoverable(e)) {
        return Err(e.clone());
    }
    let types = types.map_err(missing_process)?.value;
    let mut behaviors = behaviors.map_err(missing_process)?.value;

    let placed = types.iter().flat_map(|t| &t.behaviors);
    let placed: BTreeSet<String> = placed.map(|b| b.behavior.id.clone()).collect();
    // Possible when the process changes between the two requests.
    let listed = |id: &String| behaviors.iter().any(|b| b.reference_name == *id);
    if !placed.iter().all(listed) {
        return Err(AppError::new(
            ErrorCode::Unexpected,
            "The server puts a type on a level that it does not list.",
        ));
    }
    // As in a project, which does not list a level without a type. A disabled type counts.
    behaviors.retain(|b| placed.contains(&b.reference_name));
    let enabled: Vec<_> = types.into_iter().filter(|t| !t.is_disabled).collect();
    if enabled.is_empty() {
        return Err(AppError::new(
            ErrorCode::Unexpected,
            "The server lists no enabled work item types for this process.",
        ));
    }
    let levels = levels(behaviors, &enabled);
    if levels.is_empty() {
        return Err(AppError::new(
            ErrorCode::Unexpected,
            "The server lists no levels for this process.",
        ));
    }
    Ok(ProcessShape {
        levels: Some(levels),
        types: enabled
            .into_iter()
            .map(|t| ProcessType {
                name: t.name,
                states: states(t.states),
            })
            .collect(),
        dependencies: None,
        link_types: None,
        fields: None,
        unlisted_states: None,
    })
}

/// The general 404 message names the server address and the project, which are fine here.
fn missing_process(e: AppError) -> AppError {
    match e.code {
        ErrorCode::NotFound => AppError::new(
            e.code,
            "It is not there, or it uses the XML process model, which Azure DevOps shows only through a project.",
        ),
        _ => e,
    }
}

/// The server lists each hidden state twice: once as its parent process has it and once with
/// `hidden: true`. No states (not read) when a category is unknown: a guess would later look like
/// a change of the process.
fn states(listed: Vec<wire::ProcessWorkItemState>) -> Vec<ProcessState> {
    let mut out: Vec<ProcessState> = Vec::new();
    for s in listed {
        let Some(category) = parse_category(&s.state_category) else {
            return Vec::new();
        };
        let hidden = s.hidden.then_some(true);
        match out.iter_mut().find(|o| o.name == s.name) {
            Some(first) => first.hidden = first.hidden.or(hidden),
            None => out.push(ProcessState {
                name: s.name,
                category,
                hidden,
            }),
        }
    }
    out
}

/// Bugs are on no level unless the process puts them on one: otherwise each team places them.
fn levels(mut behaviors: Vec<wire::Behavior>, types: &[wire::ProcessWorkItemType]) -> Vec<Level> {
    // Abstract base behaviors returned with real levels. They have rank 0 and are not backlog levels.
    behaviors.retain(|b| b.rank > 0);
    behaviors.sort_by_key(|b| std::cmp::Reverse(b.rank));
    let mut used = BTreeSet::new();
    behaviors
        .into_iter()
        .map(|b| Level {
            types: types
                .iter()
                .filter(|t| {
                    t.behaviors
                        .iter()
                        .any(|x| x.behavior.id == b.reference_name)
                })
                .filter(|t| used.insert(t.name.as_str()))
                .map(|t| t.name.clone())
                .collect(),
            name: b.name,
            id: Some(b.reference_name),
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;
    use crate::azure_devops::discovery::{detect, project_info};
    use crate::azure_devops::transport::PostEndpoint;
    use crate::domain::settings::{Connection, Target};

    const ID: &str = "00000000-0000-4000-8000-0000000000a1";
    const TYPES: &str = "work/processes/00000000-0000-4000-8000-0000000000a1/workitemtypes";
    const BEHAVIORS: &str = "work/processes/00000000-0000-4000-8000-0000000000a1/behaviors";

    struct Answers(Vec<(&'static str, Result<Value, ErrorCode>)>);

    impl Answers {
        fn with(mut self, resource: &'static str, answer: Result<Value, ErrorCode>) -> Self {
            self.0.insert(0, (resource, answer));
            self
        }
    }

    impl Transport for Answers {
        async fn get(
            &self,
            scope: &Scope,
            resource: &str,
            _: &[(&str, &str)],
        ) -> Result<Vec<u8>, AppError> {
            let resource = match scope {
                Scope::Team(_) => format!("team/{resource}"),
                _ => resource.to_string(),
            };
            match self.0.iter().find(|(r, _)| *r == resource) {
                Some((_, Ok(v))) => Ok(v.to_string().into_bytes()),
                Some((_, Err(code))) => Err(AppError::new(*code, "synthetic")),
                None => Err(AppError::new(ErrorCode::NotFound, "synthetic")),
            }
        }

        async fn post(&self, _: PostEndpoint, _: &Value) -> Result<Vec<u8>, AppError> {
            Err(AppError::new(ErrorCode::Server, "synthetic"))
        }
    }

    fn cases() -> Vec<Value> {
        let all: Value =
            serde_json::from_str(include_str!("../../testdata/process-both-ways.json")).unwrap();
        all["cases"].as_array().unwrap().clone()
    }

    fn server() -> Answers {
        server_of(&cases()[0])
    }

    fn server_of(case: &Value) -> Answers {
        let list = |v: &Value| Ok(json!({ "value": v }));
        let (process, project) = (&case["process"], &case["project"]);
        let template = json!({ "processTemplate": { "templateName": "Ex", "templateTypeId": ID } });
        let shown = json!({ "id": ID, "name": "Demo", "capabilities": template });
        Answers(vec![
            ("projects", list(&json!([]))),
            ("projects/Demo", Ok(shown)),
            (TYPES, list(&process["workitemtypes"])),
            (BEHAVIORS, list(&process["behaviors"])),
            ("wit/workitemtypes", list(&project["workitemtypes"])),
            (
                "work/backlogconfiguration",
                Ok(project["backlogconfiguration"].clone()),
            ),
            (
                "team/work/backlogconfiguration",
                project
                    .get("teamBacklogconfiguration")
                    .cloned()
                    .ok_or(ErrorCode::NotFound),
            ),
        ])
    }

    async fn shape(server: &Answers) -> ProcessShape {
        match read_process(server, ID).await.unwrap() {
            ProcessRead::Shape(s) => s,
            ProcessRead::NotAvailable(e) => panic!("{e}"),
        }
    }

    #[tokio::test]
    async fn reads_the_same_as_detection_through_a_project() {
        for case in cases() {
            let server = server_of(&case);
            let read = shape(&server).await;
            let mut target = Target::new(Connection::default(), "Demo");
            if case["project"].get("teamBacklogconfiguration").is_some() {
                target.team = "Demo Team".into();
            }
            let presets = crate::presets::builtin();
            let found = detect(&server, &target, &presets, || 0).await.unwrap();
            // `processDiff.test.ts` compares these two.
            assert_eq!(serde_json::to_value(&read).unwrap(), case["read"]);
            assert_eq!(
                serde_json::to_value(&found.profile).unwrap(),
                case["detected"]
            );

            let start = found.profile.starting_point.unwrap();
            // Built-in levels have other ids in a project, and their types another order.
            let plain = |s: &ProcessShape| -> Vec<(String, BTreeSet<String>)> {
                let levels = s.levels.iter().flatten();
                let types = |l: &Level| l.types.iter().cloned().collect();
                levels.map(|l| (l.name.clone(), types(l))).collect()
            };
            assert_eq!(plain(&read), plain(&start), "{}", case["name"]);
            let shown = |mut t: ProcessType| {
                t.states.retain(|s| s.hidden != Some(true));
                t
            };
            let types: Vec<_> = read.types.into_iter().map(shown).collect();
            assert!(types.iter().all(|t| start.types.contains(t)));
            // The server's own types that a process does not list.
            let placed = |t: &ProcessType| plain(&start).iter().any(|(_, l)| l.contains(&t.name));
            let mut others = start.types.iter().filter(|t| !types.contains(t));
            assert!(others.all(|t| !placed(t)));
        }
    }

    const XML_PROJECT: &str = include_str!("../../testdata/xml-project.json");

    #[tokio::test]
    async fn an_xml_project_gives_the_categories_of_the_mapping_only() {
        let all: Value = serde_json::from_str(XML_PROJECT).unwrap();
        let answers = |types: &str, rest: &str| {
            let list = |v: &Value| Ok(json!({ "value": v }));
            Answers(vec![
                ("projects/Demo", Ok(all["project"].clone())),
                ("wit/workitemtypes", list(&all[types]["workitemtypes"])),
                (
                    "work/backlogconfiguration",
                    Ok(all[rest]["backlogconfiguration"].clone()),
                ),
                (
                    "team/work/backlogconfiguration",
                    Ok(all[rest]["backlogconfiguration"].clone()),
                ),
            ])
        };
        let presets = crate::presets::builtin();
        let detected = async |server: Answers, team: &str| {
            let mut target = Target::new(Connection::default(), "Demo");
            target.team = team.into();
            let found = detect(&server, &target, &presets, || 0).await.unwrap();
            let shape = serde_json::to_value(&found.profile.starting_point).unwrap();
            (shape, found)
        };
        let shapes = &all["shapes"];
        for team in ["", "Demo Team"] {
            let (before, _) = detected(answers("before", "before"), team).await;
            assert_eq!(before, shapes["before"]);
        }

        // Only the types are imported: the new state has no category yet, the new type no states.
        let (half, _) = detected(answers("types", "before"), "").await;
        let mut expected = shapes["before"].clone();
        let types = expected["types"].as_array_mut().unwrap();
        types.push(json!({ "name": "Errand", "states": [] }));
        assert_eq!(half, expected);

        let (after, found) = detected(answers("after", "after"), "").await;
        assert_eq!(after, shapes["after"]);
        // The mapping also names states that the type does not have.
        let errand = found
            .profile
            .types
            .iter()
            .find(|t| t.name == "Errand")
            .unwrap();
        assert_eq!(errand.states.len(), 2);

        // Without the mapping no category is known.
        let bare = answers("before", "before")
            .with("work/backlogconfiguration", Err(ErrorCode::Forbidden));
        let (_, found) = detected(bare, "").await;
        let mut types = found.profile.starting_point.unwrap().types.into_iter();
        assert!(types.all(|t| t.states.is_empty()));

        // An unknown model is not an inherited one, and the notes say so.
        let refused = answers("before", "before").with("projects/Demo", Err(ErrorCode::Forbidden));
        let (unknown, found) = detected(refused, "Demo Team").await;
        assert_eq!(unknown, shapes["before"]);
        assert!(found
            .notes
            .iter()
            .any(|n| n.message.contains("process model")));

        // One state without any category leaves the others of its type, and a type whose states
        // are refused gets none from the mapping.
        let mut listed = all["before"]["workitemtypes"].clone();
        for t in listed.as_array_mut().unwrap() {
            match t["name"].as_str().unwrap() {
                "Epic" => t["states"] = json!([]),
                "Task" => {
                    let odd = json!({ "name": "Odd", "category": "Later" });
                    t["states"].as_array_mut().unwrap().push(odd);
                }
                _ => {}
            }
        }
        let partly = answers("before", "before")
            .with("wit/workitemtypes", Ok(json!({ "value": listed })))
            .with("wit/workitemtypes/Epic/states", Err(ErrorCode::Forbidden));
        let (partly, found) = detected(partly, "").await;
        let mut expected = shapes["before"].clone();
        expected["types"][1]["states"] = json!([]);
        assert_eq!(expected["types"][1]["name"], "Epic");
        assert_eq!(partly, expected);
        let epic = found
            .profile
            .types
            .iter()
            .find(|t| t.name == "Epic")
            .unwrap();
        assert!(epic.states.is_empty());
    }

    #[tokio::test]
    async fn an_xml_project_has_the_id_of_the_template_that_created_it() {
        let all: Value = serde_json::from_str(XML_PROJECT).unwrap();
        const PROPERTIES: &str = "projects/00000000-0000-4000-8000-0000000000b1/properties";
        let id = async |answer: Result<Value, ErrorCode>| {
            let server = Answers(vec![("projects/Demo", Ok(all["project"].clone()))])
                .with(PROPERTIES, answer);
            let info = project_info(&server, "Demo").await?;
            assert_eq!(info.process_name, "Agile");
            Ok::<_, AppError>(info.process_template_id)
        };
        let known = id(Ok(json!({ "value": all["properties"] }))).await.unwrap();
        assert_eq!(known, all["process_id"]);
        let odd = json!([{ "name": all["properties"][0]["name"], "value": "not an id" }]);
        for none in [
            Ok(json!({ "value": odd })),
            Ok(json!({ "value": [] })),
            Err(ErrorCode::Forbidden),
            Err(ErrorCode::NotFound),
        ] {
            assert_eq!(id(none).await.unwrap(), "");
        }
        // Asked again later.
        for code in [ErrorCode::Auth, ErrorCode::Network, ErrorCode::Tls] {
            assert_eq!(id(Err(code)).await.unwrap_err().code, code);
        }
        for (text, expected) in [
            ("7C0F9A523D1E4B7A9F602A5B1C8D4E11", Some(known.as_str())),
            (known.as_str(), Some(known.as_str())),
            ("00000000-0000-0000-0000-000000000000", None),
            ("7c0f-9a523d1e4b7a9f602a5b1c8d4e11", None),
            ("", None),
        ] {
            assert_eq!(guid(text).as_deref(), expected, "{text}");
        }
    }

    #[tokio::test]
    async fn leaves_out_disabled_types_and_unknown_categories_and_places_a_type_once() {
        let state = json!([{ "name": "Open", "stateCategory": "Proposed" }]);
        let on = |ids: &[&str]| -> Value {
            let one = |id| json!({ "behavior": { "id": id } });
            ids.iter().map(one).collect()
        };
        let types = json!({ "value": [
            { "name": "Twice", "states": state, "behaviors": on(&["Ex.Low", "Ex.High"]) },
            { "name": "Odd", "states": [{ "name": "Open", "stateCategory": "Later" }], "behaviors": [] },
            { "name": "Off", "isDisabled": true, "states": state, "behaviors": on(&["Ex.Low"]) },
        ] });
        let behaviors = json!({ "value": [
            { "name": "Low", "referenceName": "Ex.Low", "rank": 10 },
            { "name": "High", "referenceName": "Ex.High", "rank": 20 },
            { "name": "Unused", "referenceName": "Ex.Unused", "rank": 30 },
        ] });
        let server = server()
            .with(TYPES, Ok(types))
            .with(BEHAVIORS, Ok(behaviors));
        let read = serde_json::to_value(shape(&server).await).unwrap();
        assert_eq!(
            read,
            json!({
                "types": [
                    { "name": "Twice", "states": [{ "name": "Open", "category": "proposed" }] },
                    { "name": "Odd", "states": [] },
                ],
                "levels": [
                    { "name": "High", "types": ["Twice"], "id": "Ex.High" },
                    { "name": "Low", "types": [], "id": "Ex.Low" },
                ],
            })
        );
    }

    #[tokio::test]
    async fn a_refusal_is_not_available_and_a_sign_in_error_stays_one() {
        // As from a server that ignores `$expand`.
        let bare = json!({ "value": [{ "name": "Epic" }] });
        let empty = json!({ "value": [] });
        let another =
            json!({ "value": [{ "name": "New", "referenceName": "Ex.New", "rank": 10 }] });
        let only_abstract =
            json!({ "value": [{ "name": "Base", "referenceName": "Ex.Base", "rank": 0 }] });
        for (resource, answer, code) in [
            (TYPES, Err(ErrorCode::NotFound), ErrorCode::NotFound),
            (TYPES, Err(ErrorCode::Forbidden), ErrorCode::Forbidden),
            (TYPES, Ok(bare), ErrorCode::Server),
            (TYPES, Ok(empty), ErrorCode::Unexpected),
            (BEHAVIORS, Ok(json!("text")), ErrorCode::Server),
            (BEHAVIORS, Ok(json!({ "value": [] })), ErrorCode::Unexpected),
            (BEHAVIORS, Ok(only_abstract), ErrorCode::Unexpected),
            (BEHAVIORS, Ok(another), ErrorCode::Unexpected),
        ] {
            let server = server().with(resource, answer);
            match read_process(&server, ID).await.unwrap() {
                ProcessRead::NotAvailable(e) => assert_eq!(e.code, code, "{e}"),
                read => panic!("{resource}: {read:?}"),
            }
        }
        for code in [ErrorCode::Auth, ErrorCode::Network, ErrorCode::Tls] {
            let server = server()
                .with(TYPES, Err(ErrorCode::NotFound))
                .with(BEHAVIORS, Err(code));
            assert_eq!(read_process(&server, ID).await.unwrap_err().code, code);
        }
        // A wrong collection is not a missing process.
        let nowhere = server().with("projects", Err(ErrorCode::NotFound));
        match read_process(&nowhere, ID).await.unwrap() {
            ProcessRead::NotAvailable(e) => assert!(!e.message.contains("XML"), "{e}"),
            read => panic!("{read:?}"),
        }
        let none = read_process(&Answers(Vec::new()), "").await.unwrap();
        assert!(matches!(none, ProcessRead::NotAvailable(_)));
    }
}
