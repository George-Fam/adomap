use std::collections::{BTreeMap, BTreeSet};

use futures_util::{future, stream, StreamExt, TryStreamExt};
use serde::de::DeserializeOwned;

use crate::domain::dto::{ProjectInfo, TeamInfo};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::infer::{check_levels, infer_levels, ParentPair};
use crate::domain::process::ProcessShape;
use crate::domain::profile::{
    DependencyLink, Detection, DetectionNote, FieldMap, Level, LinkMap, NoteKind, NoteSeverity,
    NoteTarget, OptionalField, Profile, ProfileOrigin, StateDef, TypeDef, PROFILE_FORMAT,
};
use crate::domain::settings::{encode_segment, Target};
use crate::domain::work_item::StateCategory;

use super::process::guid;
use super::shape;
use super::transport::{Scope, Transport};
use super::wiql::{self, decode, field as wiql_field, quote as wiql_quote};
use super::wire;

const MAX_SKIPPED_LINK_TYPES: usize = 3;
const LINK_SAMPLE_CAP: usize = 2000;
/// `backlogFields.typeFields` role of the field the backlog uses as effort (points).
const EFFORT_ROLE: &str = "Effort";
/// `backlogFields.typeFields` role of the field that orders the backlog (rank).
const ORDER_ROLE: &str = "Order";
const DEPENDENCY_TOPOLOGY: &str = "dependency";
const WORK_ITEM_LINK_USAGE: &str = "workItemLink";
/// WIQL pseudo-field holding a link's type in `FROM WorkItemLinks` queries.
pub(crate) const WIQL_LINK_TYPE: &str = "System.Links.LinkType";

pub async fn field_names<T: Transport>(transport: &T) -> Result<BTreeSet<String>, AppError> {
    Ok(list_fields(transport)
        .await?
        .into_iter()
        .map(|f| f.reference_name)
        .collect())
}

async fn list_fields<T: Transport>(transport: &T) -> Result<Vec<wire::Field>, AppError> {
    let list: wire::List<wire::Field> =
        get_json(transport, &Scope::Project, "wit/fields", &[]).await?;
    Ok(list.value)
}

/// Field types (`wit/fields` `type`, compared ignoring case) that hold free text.
const TEXT_FIELD_TYPES: [&str; 3] = ["string", "plainText", "html"];
/// Reference name namespaces of the fields the server and its stock processes define; any
/// other field was added for the project (e.g. `Custom.`).
const STOCK_FIELD_NAMESPACES: [&str; 2] = ["System.", "Microsoft."];

/// Sorted by display name; decided from field metadata only, never from the field's name.
fn custom_text_fields(fields: &[wire::Field]) -> Vec<String> {
    let mut found: Vec<&wire::Field> = fields
        .iter()
        .filter(|f| {
            f.field_type
                .as_deref()
                .is_some_and(|t| TEXT_FIELD_TYPES.iter().any(|k| k.eq_ignore_ascii_case(t)))
        })
        .filter(|f| {
            let r = f.reference_name.to_ascii_lowercase();
            !STOCK_FIELD_NAMESPACES
                .iter()
                .any(|ns| r.starts_with(&ns.to_ascii_lowercase()))
        })
        .collect();
    found.sort_by(|a, b| {
        a.name
            .to_lowercase()
            .cmp(&b.name.to_lowercase())
            .then_with(|| a.reference_name.cmp(&b.reference_name))
    });
    found
        .into_iter()
        .map(|f| f.reference_name.clone())
        .collect()
}

/// `now`: the host clock, Unix seconds, read once when the profile is built (core reads none:
/// `std::time::SystemTime` is not available on `wasm32-unknown-unknown`).
pub async fn detect<T: Transport>(
    transport: &T,
    target: &Target,
    presets: &[Profile],
    now: impl FnOnce() -> u64,
) -> Result<Detection, AppError> {
    read(transport, target, presets, true, now).await
}

/// The same for a comparison with a saved profile, not for a new one. Without queries, notes and
/// guesses: what the server does not tell is left out of the starting point. The team that a
/// person chose does not count, because the answer is for everybody in the project.
pub async fn check<T: Transport>(
    transport: &T,
    target: &Target,
    presets: &[Profile],
    now: impl FnOnce() -> u64,
) -> Result<Detection, AppError> {
    let mut target = target.clone();
    target.team.clear();
    let mut found = read(transport, &target, presets, false, now).await?;
    found.notes.clear();
    Ok(found)
}

async fn read<T: Transport>(
    transport: &T,
    target: &Target,
    presets: &[Profile],
    thorough: bool,
    now: impl FnOnce() -> u64,
) -> Result<Detection, AppError> {
    let mut notes = Notes::default();

    // Types first: required, and a wrong project fails here with the server's error.
    let (mut types, type_fields, mut uncategorised) = load_types(transport, &mut notes).await?;
    let known: BTreeSet<String> = types.iter().map(|t| t.name.clone()).collect();

    let preset = closest_preset(presets, &known).ok_or_else(|| {
        AppError::new(
            ErrorCode::Unexpected,
            "No preset is available to take the system fields from.",
        )
    })?;
    let overlap = preset
        .types
        .iter()
        .filter(|t| known.contains(&t.name))
        .count();
    // The summary says "closest to Agile": the preset's display name without its " (preset)" suffix,
    // which only marks a profile's origin in its name.
    let closest = (overlap > 0).then(|| {
        let name = preset.name.as_str();
        name.strip_suffix(" (preset)").unwrap_or(name).to_owned()
    });
    if overlap == 0 {
        notes.warn(&[NoteTarget::Fields, NoteTarget::Links], format!(
            "No preset shares a type with the server; system fields and the parent link are taken from {} unverified.",
            preset.name
        ));
    } else {
        notes.info(format!(
            "Closest preset: {} ({overlap} shared types); system fields and the parent link are taken from it.",
            preset.name
        ));
    }

    let (server_fields, custom_text) = match soft(list_fields(transport)).await? {
        Ok(list) => (
            Some(list.iter().map(|f| f.reference_name.clone()).collect()),
            custom_text_fields(&list),
        ),
        Err(e) => {
            notes.warn(&[NoteTarget::Fields], format!(
                "Fields could not be listed ({}); points, priority, the blocked flag and the optional date and rank fields are left unset.",
                e.message
            ));
            (None, Vec::new())
        }
    };

    let relation_types = match soft(get_json::<wire::List<wire::RelationType>, _>(
        transport,
        &Scope::Collection,
        "wit/workitemrelationtypes",
        &[],
    ))
    .await?
    {
        Ok(list) => Some(list.value),
        Err(e) => {
            notes.warn(
                &[NoteTarget::Links],
                format!(
                    "Link types could not be listed ({}); links are taken from {} unverified.",
                    e.message, preset.name
                ),
            );
            None
        }
    };
    let mut links = link_map(preset, presets, relation_types.as_deref(), &mut notes);
    let parent_opposite = relation_types.as_deref().and_then(|rels| {
        rels.iter()
            .find(|r| r.reference_name == links.parent)
            .and_then(|r| r.attributes.opposite_end_reference_name.clone())
    });

    let project = soft(get_project(transport, &target.project)).await?;
    // Only an inherited process gives the right category for every state of a type.
    let inherited = project.as_ref().is_ok_and(|p| !template_of(p).0.is_empty());
    if !inherited && !project.as_ref().is_ok_and(has_xml_model) {
        notes.warn(
            &[NoteTarget::States],
            "Azure DevOps did not give the process model of the project; check the categories of the states.",
        );
    }
    let default_team = project.as_ref().ok().and_then(|p| p.default_team.clone());
    let (backlog, of_team) = load_backlog(transport, target, project, &mut notes).await?;
    // What a team hides becomes a setting of the project, the same for everybody. So it comes from
    // the default team, and never from a team that a person chose.
    let default_backlog = match default_team {
        Some(t) if !target.team.trim().is_empty() && !same_name(&target.team, &t.name) => {
            let scope = Scope::Team(t.name);
            soft(backlog_configuration(transport, &scope)).await?.ok()
        }
        Some(_) if of_team => backlog.clone(),
        _ => None,
    };
    let mut without_team = None;
    if !thorough {
        let process = soft(backlog_configuration(transport, &Scope::Project)).await?;
        without_team = process.ok();
    }
    let backlog = backlog.or_else(|| without_team.clone());
    let sample = if thorough {
        soft(sample_parent_pairs(
            transport,
            &preset.fields,
            &links.parent,
            parent_opposite.as_deref(),
        ))
        .await?
    } else {
        Ok((Vec::new(), 0))
    };
    let sample = match sample {
        Ok((pairs, total)) => {
            if total > pairs.len() {
                notes.info(format!("Parent links sampled: {} of {total}.", pairs.len()));
            }
            Some(pairs)
        }
        Err(e) => {
            notes.warn(&[NoteTarget::Levels], format!(
                "Parent links could not be sampled ({}); levels are not cross-checked with the data.",
                e.message
            ));
            None
        }
    };
    let pairs = sample.as_deref().unwrap_or(&[]);

    let without_states: Vec<String> = types
        .iter()
        .filter(|t| t.states.is_empty())
        .map(|t| t.name.clone())
        .collect();
    let mut levels = Vec::new();
    let team_hidden_types = default_backlog
        .map(|cfg| hidden_types(&cfg, &known, &mut notes))
        .unwrap_or_default();
    let mut process_levels = None;
    if let Some(cfg) = &backlog {
        levels = backlog_levels(cfg, &known, &mut notes);
        if levels.is_empty() {
            notes.warn(
                &[NoteTarget::Levels],
                "The backlog configuration has no visible level with a known type.",
            );
        } else {
            notes.info("Levels from the backlog configuration.");
        }
        apply_mapped_states(
            &mut types,
            &cfg.work_item_type_mapped_states,
            inherited,
            &mut notes,
        );
        for m in &cfg.work_item_type_mapped_states {
            if let Some(left) = uncategorised.get_mut(&m.work_item_type_name) {
                left.retain(|s| m.states.get(s).and_then(|c| parse_category(c)).is_none());
            }
        }
        // A team puts bugs on a level of its choice, and its answer does not tell when the process
        // does so itself. Read without a team, the levels are those of the process (checked on
        // Server 25H2). Unread when the profile takes its levels from somewhere else.
        if thorough && !levels.is_empty() {
            let process = soft(backlog_configuration(transport, &Scope::Project)).await?;
            without_team = process.ok();
        }
        process_levels = without_team
            .map(|cfg| shape::levels(&cfg, &known))
            .filter(|levels| !levels.is_empty());
    }
    if thorough && levels.is_empty() {
        levels = category_levels(transport, &types, pairs, preset, &mut notes).await?;
    }
    if thorough && levels.is_empty() {
        levels = keep_known(infer_levels(pairs), &known);
        if !levels.is_empty() {
            notes.warn(
                &[NoteTarget::Levels],
                "Levels inferred from parent links in the data; review them.",
            );
        }
    }
    if thorough && levels.is_empty() {
        levels = keep_known(preset.levels.clone(), &known);
        if levels.is_empty() {
            notes.warn(
                &[NoteTarget::Levels],
                format!(
                    "No levels could be determined, not even from {}; add them by hand.",
                    preset.name
                ),
            );
        } else {
            notes.warn(&[NoteTarget::Levels], format!(
                "Levels taken from {}: the server gave no backlog configuration, type categories or parent links.",
                preset.name
            ));
        }
    }

    match &sample {
        Some(p) if p.is_empty() => notes.info("No parent links found to cross-check the levels."),
        Some(p) => {
            let mismatches = check_levels(&levels, p);
            if mismatches.is_empty() {
                notes.info(format!(
                    "Levels match the {} sampled parent links.",
                    p.len()
                ));
            }
            notes.0.extend(mismatches);
        }
        None => {}
    }

    let mut counted = false;
    if thorough {
        (links.dependencies, counted) = used_dependencies(
            transport,
            &preset.fields,
            std::mem::take(&mut links.dependencies),
            &levels,
            presets,
            &mut notes,
        )
        .await?;
    }

    let role = |name: &str| {
        backlog
            .as_ref()
            .and_then(|b| b.backlog_fields.as_ref())
            .and_then(|f| f.type_fields.get(name))
            .cloned()
    };
    let mut fields = field_map(
        preset,
        presets,
        server_fields.as_ref(),
        role(EFFORT_ROLE),
        role(ORDER_ROLE),
        &mut notes,
    );
    fields.blocked_flag = blocked_flag(
        preset,
        presets,
        server_fields.as_ref(),
        &type_fields,
        &levels,
        &mut notes,
    );

    let mapped = backlog
        .as_ref()
        .map_or(&[][..], |b| &b.work_item_type_mapped_states);
    let mut process_types = shape::types(&types, &uncategorised, (!inherited).then_some(mapped));
    // The mapping alone is not the list of a type's states.
    for t in &mut process_types {
        if without_states.contains(&t.name) {
            t.states.clear();
        }
    }
    let starting_point = ProcessShape {
        types: process_types,
        levels: process_levels,
        dependencies: (counted && relation_types.is_some()).then(|| links.dependencies.clone()),
        link_types: relation_types.as_deref().and_then(server_dependency_pairs),
        fields: server_fields.as_ref().map(|_| shape::fields(&fields)),
        unlisted_states: None,
    };

    let hidden_types = preset
        .hidden_types
        .iter()
        .filter(|t| known.contains(*t))
        .cloned()
        .collect();

    Ok(Detection {
        profile: Profile {
            format: PROFILE_FORMAT,
            id: String::new(),
            name: format!("Detected from {}", target.project),
            origin: ProfileOrigin::Detected { at: now() },
            process_template_id: String::new(),
            levels,
            types,
            hidden_types,
            hidden_states: Vec::new(),
            links,
            fields,
            blocked_states: Vec::new(),
            dependency_types: Vec::new(),
            declined_fields: Vec::new(),
            starting_point: Some(starting_point),
        },
        notes: notes.0,
        closest_preset: closest,
        custom_text_fields: custom_text,
        server_fields: server_fields.map(Vec::from_iter).unwrap_or_default(),
        team_hidden_types,
        link_names: relation_types
            .as_deref()
            .map(link_names)
            .unwrap_or_default(),
        process_per_project: !inherited,
    })
}

#[derive(Default)]
struct Notes(Vec<DetectionNote>);

impl Notes {
    fn info(&mut self, message: impl Into<String>) {
        self.push(
            NoteSeverity::Info,
            NoteKind::Info,
            Vec::new(),
            message.into(),
        );
    }
    fn warn(&mut self, targets: &[NoteTarget], message: impl Into<String>) {
        self.push(
            NoteSeverity::Warning,
            NoteKind::Warning,
            targets.to_vec(),
            message.into(),
        );
    }
    fn not_detected(
        &mut self,
        severity: NoteSeverity,
        targets: Vec<NoteTarget>,
        message: impl Into<String>,
    ) {
        self.push(severity, NoteKind::NotDetected, targets, message.into());
    }
    fn push(
        &mut self,
        severity: NoteSeverity,
        kind: NoteKind,
        targets: Vec<NoteTarget>,
        message: String,
    ) {
        self.0.push(DetectionNote {
            severity,
            kind,
            message,
            targets,
        });
    }
}

const fn field(field: OptionalField) -> NoteTarget {
    NoteTarget::Field { field }
}

/// Errors worth falling back from: the server answered but would not or could not serve this
/// resource. Network, TLS and authentication errors stop detection instead.
pub(super) fn recoverable(e: &AppError) -> bool {
    matches!(
        e.code,
        ErrorCode::Forbidden
            | ErrorCode::NotFound
            | ErrorCode::Server
            | ErrorCode::Unexpected
            | ErrorCode::InvalidInput
    )
}

/// Outer `Err`: stop detection. Inner `Err`: fall back.
pub(super) async fn soft<T>(
    f: impl std::future::Future<Output = Result<T, AppError>>,
) -> Result<Result<T, AppError>, AppError> {
    match f.await {
        Err(e) if !recoverable(&e) => Err(e),
        r => Ok(r),
    }
}

pub(super) async fn get_json<R: DeserializeOwned, T: Transport>(
    transport: &T,
    scope: &Scope,
    resource: &str,
    query: &[(&str, &str)],
) -> Result<R, AppError> {
    let body = transport.get(scope, resource, query).await?;
    decode(&body, resource)
}

pub(super) fn parse_category(s: &str) -> Option<StateCategory> {
    match s.to_ascii_lowercase().replace([' ', '_'], "").as_str() {
        "proposed" => Some(StateCategory::Proposed),
        "inprogress" => Some(StateCategory::InProgress),
        "resolved" => Some(StateCategory::Resolved),
        "completed" => Some(StateCategory::Completed),
        "removed" => Some(StateCategory::Removed),
        _ => None,
    }
}

type TypeFields = BTreeMap<String, BTreeSet<String>>;
/// By type, the states for which the server gave no known category.
type Uncategorised = BTreeMap<String, BTreeSet<String>>;

async fn load_types<T: Transport>(
    transport: &T,
    notes: &mut Notes,
) -> Result<(Vec<TypeDef>, TypeFields, Uncategorised), AppError> {
    let list: wire::List<wire::WorkItemType> =
        get_json(transport, &Scope::Project, "wit/workitemtypes", &[]).await?;
    let mut types = Vec::new();
    let mut type_fields = TypeFields::new();
    let mut unknown = BTreeSet::new();
    let mut uncategorised = Uncategorised::new();
    let mut disabled = 0;
    for wt in list.value {
        if wt.is_disabled {
            disabled += 1;
            continue;
        }
        let mut states = wt.states;
        if states.is_empty() {
            let resource = format!("wit/workitemtypes/{}/states", encode_segment(&wt.name));
            match soft(get_json::<wire::List<wire::WorkItemStateColor>, _>(
                transport,
                &Scope::Project,
                &resource,
                &[],
            ))
            .await?
            {
                Ok(l) => states = l.value,
                Err(e) => notes.warn(
                    &[NoteTarget::States],
                    format!(
                        "States of {} could not be read ({}); add them by hand.",
                        wt.name, e.message
                    ),
                ),
            }
        }
        let states = states
            .into_iter()
            .map(|s| {
                let category = s.category.as_deref().and_then(parse_category);
                if category.is_none() {
                    unknown.insert(format!("{} / {}", wt.name, s.name));
                    let states = uncategorised.entry(wt.name.clone()).or_default();
                    states.insert(s.name.clone());
                }
                StateDef {
                    name: s.name,
                    category: category.unwrap_or_default(),
                    color: s.color.unwrap_or_default(),
                }
            })
            .collect();
        if !wt.fields.is_empty() {
            type_fields.insert(
                wt.name.clone(),
                wt.fields.into_iter().map(|f| f.reference_name).collect(),
            );
        }
        types.push(TypeDef {
            name: wt.name,
            color: wt.color.unwrap_or_default(),
            states,
        });
    }
    if disabled > 0 {
        notes.info(format!("{disabled} disabled type(s) left out."));
    }
    if !unknown.is_empty() {
        notes.warn(
            &[NoteTarget::States],
            format!(
                "States without a known category, set to proposed: {}.",
                unknown.into_iter().collect::<Vec<_>>().join(", ")
            ),
        );
    }
    if types.is_empty() {
        return Err(AppError::new(
            ErrorCode::Unexpected,
            "The server lists no enabled work item types for this project.",
        ));
    }
    Ok((types, type_fields, uncategorised))
}

/// The preset sharing the most type names with the server; the first one on a tie.
fn closest_preset<'a>(presets: &'a [Profile], known: &BTreeSet<String>) -> Option<&'a Profile> {
    let mut best: Option<(&Profile, usize)> = None;
    for p in presets {
        let n = p.types.iter().filter(|t| known.contains(&t.name)).count();
        if best.is_none_or(|(_, b)| n > b) {
            best = Some((p, n));
        }
    }
    best.map(|(p, _)| p)
}

fn keep_known(levels: Vec<Level>, known: &BTreeSet<String>) -> Vec<Level> {
    levels
        .into_iter()
        .map(|l| Level {
            name: l.name,
            types: l.types.into_iter().filter(|t| known.contains(t)).collect(),
            id: l.id,
        })
        .filter(|l| !l.types.is_empty())
        .collect()
}

/// Server error code of "the backlog iteration path that you specified is no longer valid"
/// (`InvalidTeamSettingsException`, HTTP 500): a team whose backlog iteration is not set, as a
/// team created through REST is until someone sets it (seen on Server 25H2).
const NO_BACKLOG_ITERATION: &str = "TF400497";

/// With `Scope::Project` the answer holds no setting of any team, not even of the default team.
async fn backlog_configuration<T: Transport>(
    transport: &T,
    scope: &Scope,
) -> Result<wire::BacklogConfiguration, AppError> {
    get_json(transport, scope, "work/backlogconfiguration", &[]).await
}

fn same_name(a: &str, b: &str) -> bool {
    a.trim().to_lowercase() == b.trim().to_lowercase()
}

/// Also whether it is the answer for a team: the chosen one, or else the default one.
async fn load_backlog<T: Transport>(
    transport: &T,
    target: &Target,
    project: Result<wire::Project, AppError>,
    notes: &mut Notes,
) -> Result<(Option<wire::BacklogConfiguration>, bool), AppError> {
    let team = if !target.team.is_empty() {
        Some(target.team.clone())
    } else {
        match project {
            Ok(p) => p.default_team.map(|t| t.name),
            Err(e) => {
                notes.warn(&[NoteTarget::Levels], format!(
                    "The project could not be read ({}); trying the backlog configuration without a team.",
                    e.message
                ));
                None
            }
        }
    };
    let scope = match &team {
        Some(t) => Scope::Team(t.clone()),
        None => Scope::Project,
    };
    let backlog =
        |scope: Scope| async move { soft(backlog_configuration(transport, &scope)).await };
    let mut result = backlog(scope).await?;
    let of_team = team.is_some() && result.is_ok();
    let mut source = team.map(|t| format!("team {t}"));
    // A team chosen in the settings that cannot serve its backlog (e.g. a new team without a
    // backlog iteration: HTTP 500 TF400497): the project's default team instead.
    if let (Err(e), false) = (&result, target.team.is_empty()) {
        let mut note = format!(
            "The backlog configuration of team {} is unavailable ({}); trying the project's default team.",
            target.team, e.message
        );
        if e.message.contains(NO_BACKLOG_ITERATION) {
            note.push_str(&format!(
                " Team {} has no backlog iteration set: open its settings in Azure DevOps.",
                target.team
            ));
        }
        notes.warn(&[NoteTarget::Levels], note);
        result = backlog(Scope::Project).await?;
        source = Some("the project's default team".into());
    }
    match result {
        Ok(cfg) => {
            if let Some(s) = &source {
                notes.info(format!("Backlog configuration of {s}."));
            }
            Ok((Some(cfg), of_team))
        }
        Err(e) => {
            notes.warn(
                &[NoteTarget::Levels],
                format!(
                "The backlog configuration is unavailable ({}); falling back to type categories.",
                e.message
            ),
            );
            Ok((None, false))
        }
    }
}

type PlacedTypes<'a> = Vec<(&'a wire::BacklogLevel, Vec<String>)>;

/// Portfolio backlogs by rank (highest first), then requirements, then tasks. A type is kept in its
/// first level only. Unknown or disabled types are left out, and returned apart.
fn placed_types<'a>(
    cfg: &'a wire::BacklogConfiguration,
    known: &BTreeSet<String>,
) -> (PlacedTypes<'a>, BTreeSet<String>) {
    let mut used = BTreeSet::new();
    let mut unknown = BTreeSet::new();
    let mut levels = Vec::new();
    for b in shape::backlogs(cfg) {
        let mut types = Vec::new();
        for t in &b.work_item_types {
            if !known.contains(&t.name) {
                unknown.insert(t.name.clone());
            } else if used.insert(t.name.clone()) {
                types.push(t.name.clone());
            }
        }
        if !types.is_empty() {
            levels.push((b, types));
        }
    }
    (levels, unknown)
}

/// With the levels that the team hides. Nothing when it shows no level.
fn backlog_levels(
    cfg: &wire::BacklogConfiguration,
    known: &BTreeSet<String>,
    notes: &mut Notes,
) -> Vec<Level> {
    let (placed, unknown) = placed_types(cfg, known);
    if placed.iter().all(|(b, _)| b.is_hidden) {
        return Vec::new();
    }
    if !unknown.is_empty() {
        notes.warn(
            &[NoteTarget::Types],
            format!(
                "Backlog types that are disabled or not listed, left out: {}.",
                unknown.into_iter().collect::<Vec<_>>().join(", ")
            ),
        );
    }
    let level = |(b, types): (&wire::BacklogLevel, Vec<String>)| Level {
        name: b.name.clone(),
        types,
        id: b.id.clone(),
    };
    placed.into_iter().map(level).collect()
}

/// The types of the levels that the team hides. Nothing when it shows no level.
fn hidden_types(
    cfg: &wire::BacklogConfiguration,
    known: &BTreeSet<String>,
    notes: &mut Notes,
) -> Vec<String> {
    let (hidden, shown): (Vec<_>, Vec<_>) = placed_types(cfg, known)
        .0
        .into_iter()
        .partition(|(b, _)| b.is_hidden);
    if hidden.is_empty() || shown.is_empty() {
        return Vec::new();
    }
    let names: Vec<_> = hidden.iter().map(|(b, _)| b.name.as_str()).collect();
    notes.info(format!(
        "Levels that the default team hides: {}. They are in the profile, for other projects of the process.",
        names.join(", ")
    ));
    hidden.into_iter().flat_map(|(_, types)| types).collect()
}

/// The backlog configuration's state categories win over the type list's.
fn apply_mapped_states(
    types: &mut [TypeDef],
    mapped: &[wire::TypeMappedStates],
    inherited: bool,
    notes: &mut Notes,
) {
    let mut unknown = BTreeSet::new();
    for m in mapped {
        let Some(t) = types.iter_mut().find(|t| t.name == m.work_item_type_name) else {
            continue;
        };
        for (state, cat) in &m.states {
            let Some(category) = parse_category(cat) else {
                unknown.insert(format!("{} / {state}: {cat}", t.name));
                continue;
            };
            match t.states.iter_mut().find(|s| &s.name == state) {
                Some(s) => s.category = category,
                // With the XML process model the mapping belongs to a category of types and also
                // names states that this type does not have.
                None if !inherited => {}
                None => t.states.push(StateDef {
                    name: state.clone(),
                    category,
                    color: String::new(),
                }),
            }
        }
    }
    if !unknown.is_empty() {
        notes.warn(
            &[NoteTarget::States],
            format!(
                "Unknown state categories in the backlog configuration, ignored: {}.",
                unknown.into_iter().collect::<Vec<_>>().join(", ")
            ),
        );
    }
}

async fn type_categories<T: Transport>(
    transport: &T,
) -> Result<Vec<wire::WorkItemTypeCategory>, AppError> {
    let list: wire::List<wire::WorkItemTypeCategory> = get_json(
        transport,
        &Scope::Project,
        "wit/workitemtypecategories",
        &[],
    )
    .await?;
    Ok(list.value)
}

/// Categories have no inherent order; order them from sampled parent links, or else the closest preset.
async fn category_levels<T: Transport>(
    transport: &T,
    types: &[TypeDef],
    pairs: &[ParentPair],
    preset: &Profile,
    notes: &mut Notes,
) -> Result<Vec<Level>, AppError> {
    let cats = match soft(type_categories(transport)).await? {
        Ok(l) => l,
        Err(e) => {
            notes.warn(
                &[NoteTarget::Levels],
                format!(
                    "Type categories are unavailable ({}); falling back to parent links.",
                    e.message
                ),
            );
            return Ok(Vec::new());
        }
    };
    let mut cat_of: BTreeMap<&str, &str> = BTreeMap::new();
    let mut groups: Vec<(&wire::WorkItemTypeCategory, Vec<String>)> = Vec::new();
    for c in &cats {
        let mut members = Vec::new();
        for t in types {
            if c.work_item_types.iter().any(|r| r.name == t.name)
                && !cat_of.contains_key(t.name.as_str())
            {
                cat_of.insert(&t.name, &c.reference_name);
                members.push(t.name.clone());
            }
        }
        if !members.is_empty() {
            groups.push((c, members));
        }
    }
    let group_of = |reference: &str| groups.iter().find(|(c, _)| c.reference_name == reference);

    let cat_pairs: Vec<ParentPair> = pairs
        .iter()
        .filter_map(|p| {
            Some(ParentPair {
                child_type: cat_of.get(p.child_type.as_str())?.to_string(),
                parent_type: cat_of.get(p.parent_type.as_str())?.to_string(),
            })
        })
        .collect();

    let levels: Vec<Level> = if !cat_pairs.is_empty() {
        infer_levels(&cat_pairs)
            .into_iter()
            .map(|l| {
                let found: Vec<_> = l.types.iter().filter_map(|r| group_of(r)).collect();
                Level {
                    name: found
                        .iter()
                        .map(|(c, _)| c.name.clone())
                        .collect::<Vec<_>>()
                        .join(" / "),
                    types: found.iter().flat_map(|(_, m)| m.clone()).collect(),
                    id: None,
                }
            })
            .collect()
    } else {
        let mut ranked: Vec<(usize, Level)> = groups
            .iter()
            .filter_map(|(c, members)| {
                let rank = members.iter().filter_map(|t| preset.level_of(t)).min()?;
                Some((
                    rank,
                    Level {
                        name: c.name.clone(),
                        types: members.clone(),
                        id: None,
                    },
                ))
            })
            .collect();
        ranked.sort_by_key(|(r, _)| *r);
        ranked.into_iter().map(|(_, l)| l).collect()
    };
    if levels.is_empty() {
        notes.warn(
            &[NoteTarget::Levels],
            "Type categories give no levels; falling back to parent links.",
        );
    } else if cat_pairs.is_empty() {
        notes.warn(
            &[NoteTarget::Levels],
            format!(
                "Levels from type categories, ordered like {}; review them.",
                preset.name
            ),
        );
    } else {
        notes.warn(
            &[NoteTarget::Levels],
            "Levels from type categories, ordered by parent links; review them.",
        );
    }
    Ok(levels)
}

async fn sample_parent_pairs<T: Transport>(
    transport: &T,
    fields: &FieldMap,
    parent: &str,
    parent_opposite: Option<&str>,
) -> Result<(Vec<ParentPair>, usize), AppError> {
    let query = format!(
        "SELECT {id} FROM WorkItemLinks WHERE [Source].{project} = @project AND [{WIQL_LINK_TYPE}] = {link} MODE (MustContain)",
        id = wiql_field(&fields.id)?,
        project = wiql_field(&fields.project)?,
        link = wiql_quote(parent),
    );
    let wiql = wiql::query(transport, query).await?;
    let mut links: Vec<(u32, u32)> = Vec::new();
    for r in &wiql.work_item_relations {
        let (Some(rel), Some(s), Some(t)) = (&r.rel, &r.source, &r.target) else {
            continue;
        };
        if rel == parent {
            links.push((s.id, t.id));
        } else if Some(rel.as_str()) == parent_opposite {
            links.push((t.id, s.id));
        }
    }
    let total = links.len();
    links.truncate(LINK_SAMPLE_CAP);

    let ids: Vec<u32> = links
        .iter()
        .flat_map(|&(c, p)| [c, p])
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    let items = wiql::work_items(transport, &ids, |ids| wire::BatchRequest {
        ids,
        expand: None,
        fields: Some(vec![fields.item_type.clone()]),
        error_policy: "Omit".into(),
        as_of: None,
    })
    .await?;
    let mut type_of: BTreeMap<u32, String> = BTreeMap::new();
    for item in items {
        if let Some(t) = item.fields.get(&fields.item_type).and_then(|v| v.as_str()) {
            type_of.insert(item.id, t.to_string());
        }
    }
    let pairs = links
        .iter()
        .filter_map(|(c, p)| {
            Some(ParentPair {
                child_type: type_of.get(c)?.clone(),
                parent_type: type_of.get(p)?.clone(),
            })
        })
        .collect();
    Ok((pairs, total))
}

fn link_map(
    preset: &Profile,
    presets: &[Profile],
    rels: Option<&[wire::RelationType]>,
    notes: &mut Notes,
) -> LinkMap {
    let Some(rels) = rels else {
        return preset.links.clone();
    };
    let exists = |name: &str| rels.iter().any(|r| r.reference_name == name);
    let parent = preset.links.parent.clone();
    if !exists(&parent) {
        notes.warn(
            &[NoteTarget::Links],
            format!(
                "The parent link {parent} from {} is not among the server's link types.",
                preset.name
            ),
        );
    }
    let dependencies = match server_dependency_pairs(rels) {
        Some(d) => {
            if d.is_empty() {
                notes.info("The server has no dependency link types.");
            } else {
                notes.info(format!(
                    "{} dependency link type pair(s) on the server.",
                    d.len()
                ));
            }
            d
        }
        None => {
            let mut out: Vec<DependencyLink> = Vec::new();
            for d in std::iter::once(preset)
                .chain(presets)
                .flat_map(|p| &p.links.dependencies)
            {
                if exists(&d.forward) && exists(&d.reverse) && !out.contains(d) {
                    out.push(d.clone());
                }
            }
            notes.warn(&[NoteTarget::Links], format!(
                "The server's dependency link types cannot be paired; using {} preset pair(s) that exist on the server.",
                out.len()
            ));
            out
        }
    };
    LinkMap {
        parent,
        dependencies,
    }
}

fn forward_names<'a>(pairs: impl IntoIterator<Item = &'a DependencyLink>) -> String {
    let names: Vec<&str> = pairs.into_iter().map(|d| d.forward.as_str()).collect();
    if names.is_empty() {
        "none".into()
    } else {
        names.join(", ")
    }
}

/// The server has dependency-topology link types for tests and shared steps, so keep only pairs
/// with links between level items (or preset pairs if counting fails: then `false`).
async fn used_dependencies<T: Transport>(
    transport: &T,
    fields: &FieldMap,
    candidates: Vec<DependencyLink>,
    levels: &[Level],
    presets: &[Profile],
    notes: &mut Notes,
) -> Result<(Vec<DependencyLink>, bool), AppError> {
    if candidates.is_empty() {
        return Ok((candidates, true));
    }
    let mut candidates = candidates;
    let mut skipped: Vec<DependencyLink> = Vec::new();
    let counts = loop {
        let e = match soft(count_dependency_links(
            transport,
            fields,
            &candidates,
            levels,
        ))
        .await?
        {
            Ok(c) => break c,
            Err(e) => e,
        };
        // Refused for one link type it names (Services lists some that WIQL rejects): retry
        // without that type, a bounded number of times.
        if skipped.len() < MAX_SKIPPED_LINK_TYPES && candidates.len() > 1 {
            if let Some(i) = refused_link_type(&e, &candidates) {
                skipped.push(candidates.remove(i));
                continue;
            }
        }
        let (kept, left): (Vec<_>, Vec<_>) = candidates
            .into_iter()
            .partition(|d| presets.iter().any(|p| p.links.dependencies.contains(d)));
        notes.warn(&[NoteTarget::Links], format!(
            "Dependency links could not be counted ({}); kept the link types a preset lists: {}; left out: {}. Review them in the profile.",
            e.message,
            forward_names(&kept),
            forward_names(&left)
        ));
        skipped_note(&skipped, notes);
        return Ok((kept, false));
    };
    skipped_note(&skipped, notes);
    let (used, unused): (Vec<_>, Vec<_>) = candidates
        .into_iter()
        .zip(counts)
        .partition(|(_, n)| *n > 0);
    if used.is_empty() {
        notes.not_detected(
            NoteSeverity::Info,
            vec![NoteTarget::Links],
            "No dependency links between items on the levels, so no dependency link type is set; set one in the profile if needed.",
        );
    } else {
        notes.info(format!(
            "Dependency links in use between items on the levels: {}.",
            used.iter()
                .map(|(d, n)| format!("{} ({n})", d.forward))
                .collect::<Vec<_>>()
                .join(", ")
        ));
        if !unused.is_empty() {
            notes.info(format!(
                "Dependency link types with no link between items on the levels, left out: {}.",
                forward_names(unused.iter().map(|(d, _)| d))
            ));
        }
    }
    Ok((used.into_iter().map(|(d, _)| d).collect(), true))
}

/// The candidate whose link type a refused query names: a 400-class refusal whose server
/// message quotes exactly one candidate end's reference name (e.g. Services' "not a valid name
/// of Link Type ... «'<name>'»"). `None` otherwise.
fn refused_link_type(e: &AppError, candidates: &[DependencyLink]) -> Option<usize> {
    if e.code != ErrorCode::Unexpected {
        return None;
    }
    let message = e.message.to_ascii_lowercase();
    let quoted = |name: &str| message.contains(&format!("'{}'", name.to_ascii_lowercase()));
    let mut named = candidates
        .iter()
        .enumerate()
        .filter(|(_, d)| quoted(&d.forward) || quoted(&d.reverse))
        .map(|(i, _)| i);
    match (named.next(), named.next()) {
        (Some(i), None) => Some(i),
        _ => None,
    }
}

fn skipped_note(skipped: &[DependencyLink], notes: &mut Notes) {
    if !skipped.is_empty() {
        notes.warn(
            &[NoteTarget::Links],
            format!(
                "The server refused to count links of these dependency link types, left out: {}.",
                forward_names(skipped)
            ),
        );
    }
}

async fn count_dependency_links<T: Transport>(
    transport: &T,
    fields: &FieldMap,
    candidates: &[DependencyLink],
    levels: &[Level],
) -> Result<Vec<usize>, AppError> {
    let link_clause = candidates
        .iter()
        .map(|d| format!("[{WIQL_LINK_TYPE}] = {}", wiql_quote(&d.forward)))
        .collect::<Vec<_>>()
        .join(" OR ");
    let types: Vec<String> = levels
        .iter()
        .flat_map(|l| &l.types)
        .map(|t| wiql_quote(t))
        .collect();
    let type_clause = if types.is_empty() {
        String::new()
    } else {
        let list = types.join(", ");
        format!(
            " AND [Source].{t} IN ({list}) AND [Target].{t} IN ({list})",
            t = wiql_field(&fields.item_type)?
        )
    };
    let query = format!(
        "SELECT {id} FROM WorkItemLinks WHERE [Source].{project} = @project AND ({link_clause}){type_clause} MODE (MustContain)",
        id = wiql_field(&fields.id)?,
        project = wiql_field(&fields.project)?,
    );
    let wiql = wiql::query(transport, query).await?;
    let mut counts = vec![0; candidates.len()];
    for r in &wiql.work_item_relations {
        let (Some(rel), Some(_), Some(_)) = (&r.rel, &r.source, &r.target) else {
            continue;
        };
        if let Some(i) = candidates
            .iter()
            .position(|d| &d.forward == rel || &d.reverse == rel)
        {
            counts[i] += 1;
        }
    }
    Ok(counts)
}

fn is_work_item_link(r: &wire::RelationType) -> bool {
    let usage = r.attributes.usage.as_deref();
    usage.is_none_or(|u| u == WORK_ITEM_LINK_USAGE)
}

fn link_names(rels: &[wire::RelationType]) -> BTreeMap<String, String> {
    rels.iter()
        .filter(|r| is_work_item_link(r) && !r.name.trim().is_empty())
        .map(|r| (r.reference_name.clone(), r.name.clone()))
        .collect()
}

fn server_dependency_pairs(rels: &[wire::RelationType]) -> Option<Vec<DependencyLink>> {
    let deps: Vec<&wire::RelationType> = rels
        .iter()
        .filter(|r| {
            let a = &r.attributes;
            a.topology.as_deref() == Some(DEPENDENCY_TOPOLOGY)
                && is_work_item_link(r)
                && a.enabled != Some(false)
                // Links to another organization (Services): WIQL link queries reject them.
                && a.remote != Some(true)
        })
        .collect();
    let mut seen = BTreeSet::new();
    let mut out = Vec::new();
    for d in &deps {
        if seen.contains(&d.reference_name) {
            continue;
        }
        let opposite = d.attributes.opposite_end_reference_name.as_deref()?;
        let other = deps.iter().find(|r| r.reference_name == opposite)?;
        if other
            .attributes
            .opposite_end_reference_name
            .as_deref()
            .is_some_and(|o| o != d.reference_name)
        {
            return None;
        }
        let (fwd, rev) = match (d.attributes.is_forward, other.attributes.is_forward) {
            (Some(true), f) if f != Some(true) => (d, other),
            (f, Some(true)) if f != Some(true) => (other, d),
            _ => return None,
        };
        seen.insert(d.reference_name.clone());
        seen.insert(other.reference_name.clone());
        out.push(DependencyLink {
            forward: fwd.reference_name.clone(),
            reverse: rev.reference_name.clone(),
        });
    }
    Some(out)
}

/// Blocked reason and external owner are custom fields with no standard name, so they are left unset.
fn field_map(
    preset: &Profile,
    presets: &[Profile],
    server: Option<&BTreeSet<String>>,
    effort: Option<String>,
    order: Option<String>,
    notes: &mut Notes,
) -> FieldMap {
    let mut f = preset.fields.clone();
    let pick = |get: fn(&FieldMap) -> Option<&String>| -> Option<String> {
        let server = server?;
        std::iter::once(preset)
            .chain(presets)
            .filter_map(|p| get(&p.fields))
            .find(|c| server.contains(*c))
            .cloned()
    };
    f.points = match effort {
        Some(e) => {
            notes.info(format!("Points field from the backlog configuration: {e}."));
            Some(e)
        }
        None => pick(|f| f.points.as_ref()),
    };
    f.priority = pick(|f| f.priority.as_ref());
    f.changed_date = pick(|f| f.changed_date.as_ref());
    f.state_change_date = pick(|f| f.state_change_date.as_ref());
    f.activated_date = pick(|f| f.activated_date.as_ref());
    f.closed_date = pick(|f| f.closed_date.as_ref());
    f.target_date = pick(|f| f.target_date.as_ref());
    f.backlog_rank = match order.filter(|o| server.is_some_and(|s| s.contains(o))) {
        Some(o) => {
            notes.info(format!("Rank field from the backlog configuration: {o}."));
            Some(o)
        }
        None => pick(|f| f.backlog_rank.as_ref()),
    };
    f.blocked_reason = None;
    f.external_owner = None;
    notes.not_detected(
        NoteSeverity::Info,
        vec![
            field(OptionalField::BlockedReason),
            field(OptionalField::ExternalOwner),
            NoteTarget::BlockedStates,
            NoteTarget::DependencyTypes,
        ],
        "Blocked reason, external owner, blocked states and dependency types are not detected; set them in the profile if the process has them.",
    );
    if server.is_some() {
        let (labels, targets): (Vec<&str>, Vec<NoteTarget>) = [
            ("changed date", OptionalField::ChangedDate, &f.changed_date),
            (
                "state change date",
                OptionalField::StateChangeDate,
                &f.state_change_date,
            ),
            (
                "activated date",
                OptionalField::ActivatedDate,
                &f.activated_date,
            ),
            ("closed date", OptionalField::ClosedDate, &f.closed_date),
            ("target date", OptionalField::TargetDate, &f.target_date),
            ("rank", OptionalField::BacklogRank, &f.backlog_rank),
        ]
        .into_iter()
        .filter(|(_, _, v)| v.is_none())
        .map(|(label, key, _)| (label, field(key)))
        .unzip();
        if !labels.is_empty() {
            notes.not_detected(
                NoteSeverity::Info,
                targets,
                format!(
                    "No known field on the server for: {}; set them by hand if needed.",
                    labels.join(", ")
                ),
            );
        }
        if f.points.is_none() {
            notes.not_detected(
                NoteSeverity::Warning,
                vec![field(OptionalField::Points)],
                "No known points field exists on the server; set it by hand if needed.",
            );
        }
        if f.priority.is_none() {
            notes.not_detected(
                NoteSeverity::Warning,
                vec![field(OptionalField::Priority)],
                "No known priority field exists on the server; set it by hand if needed.",
            );
        }
    }
    if let Some(server) = server {
        let missing: Vec<&str> = [
            &f.id,
            &f.project,
            &f.title,
            &f.item_type,
            &f.state,
            &f.iteration,
            &f.tags,
            &f.assignee,
        ]
        .into_iter()
        .filter(|n| !server.contains(*n))
        .map(String::as_str)
        .collect();
        if !missing.is_empty() {
            notes.warn(
                &[NoteTarget::Fields],
                format!(
                    "System fields from {} not listed by the server: {}.",
                    preset.name,
                    missing.join(", ")
                ),
            );
        }
    }
    f
}

/// Older servers omit fields from the type list; when empty, fall back to the server's field list alone.
fn blocked_flag(
    preset: &Profile,
    presets: &[Profile],
    server: Option<&BTreeSet<String>>,
    type_fields: &TypeFields,
    levels: &[Level],
    notes: &mut Notes,
) -> Option<String> {
    let server = server?;
    let mut listed: Vec<&String> = Vec::new();
    for c in std::iter::once(preset)
        .chain(presets)
        .filter_map(|p| p.fields.blocked_flag.as_ref())
        .filter(|c| server.contains(*c))
    {
        if !listed.contains(&c) {
            listed.push(c);
        }
    }
    let target = vec![field(OptionalField::BlockedFlag)];
    let Some(first) = listed.first() else {
        notes.not_detected(
            NoteSeverity::Info,
            target,
            "No known Yes/No blocked field on the server; blocked items are told by their state only, unless one is set by hand.",
        );
        return None;
    };
    if type_fields.is_empty() {
        notes.info(format!(
            "Blocked flag field: {first} (the server did not say which types use it)."
        ));
        return Some((*first).clone());
    }
    let level_types: BTreeSet<&str> = levels
        .iter()
        .flat_map(|l| l.types.iter().map(String::as_str))
        .collect();
    let used = listed.iter().find(|c| {
        type_fields
            .iter()
            .any(|(t, fs)| level_types.contains(t.as_str()) && fs.contains(**c))
    });
    match used {
        Some(c) => {
            notes.info(format!("Blocked flag field: {c}."));
            Some((*c).clone())
        }
        None => {
            notes.not_detected(
                NoteSeverity::Info,
                target,
                format!(
                    "The server has the Yes/No blocked field {first}, but no type of the levels uses it; it is left unset."
                ),
            );
            None
        }
    }
}

/// Page size for `projects` and `teams` (the server's default `$top` is 100).
const LIST_PAGE: usize = 100;
const LIST_CONCURRENCY: usize = 8;
/// Most pages read from one list, so a server that ignores `$skip` cannot loop forever.
const LIST_MAX_PAGES: usize = 100;
/// Error code in the message of the 400 `ProjectDoesNotExistException` that `projects/{id}/teams`
/// answers for a missing or hidden project (Server 25H2). The status mapping keeps the message.
const PROJECT_MISSING: &str = "VS800075";

/// Uses `$top`/`$skip` because `Transport::get` returns only the body, not `x-ms-continuationtoken`.
async fn get_all_pages<R: DeserializeOwned, T: Transport>(
    transport: &T,
    resource: &str,
    key: impl Fn(&R) -> String,
) -> Result<Vec<R>, AppError> {
    let top = LIST_PAGE.to_string();
    let mut seen = BTreeSet::new();
    let mut all = Vec::new();
    for page in 0..LIST_MAX_PAGES {
        let skip = (page * LIST_PAGE).to_string();
        let list: wire::List<R> = get_json(
            transport,
            &Scope::Collection,
            resource,
            &[("$top", &top), ("$skip", &skip)],
        )
        .await?;
        let len = list.value.len();
        let before = all.len();
        for r in list.value {
            if seen.insert(key(&r).to_ascii_lowercase()) {
                all.push(r);
            }
        }
        if len < LIST_PAGE || all.len() == before {
            break;
        }
    }
    Ok(all)
}

pub async fn list_projects<T: Transport>(transport: &T) -> Result<Vec<ProjectInfo>, AppError> {
    let projects: Vec<wire::Project> =
        get_all_pages(transport, "projects", |p: &wire::Project| p.id.clone()).await?;
    let mut out: Vec<ProjectInfo> = stream::iter(projects)
        .map(|p| async move {
            let id = p.id.trim().to_ascii_lowercase();
            let (process_template_id, process_name) = project_process(transport, &id).await?;
            Ok::<_, AppError>(ProjectInfo {
                id,
                name: p.name,
                process_template_id,
                process_name,
            })
        })
        .buffered(LIST_CONCURRENCY)
        .try_collect()
        .await?;
    out.sort_by_key(|p| p.name.to_lowercase());
    Ok(out)
}

/// Checked on Server 25H2: `capabilities.processTemplate` gives both for an inherited process
/// (even as a Reader), and only the name with the XML process model. The id of an XML project
/// takes a request of its own, so only `project_info` asks for it. Both are empty when the server
/// refuses.
pub async fn project_process<T: Transport>(
    transport: &T,
    id: &str,
) -> Result<(String, String), AppError> {
    let Ok(p) = soft(get_project(transport, id)).await? else {
        return Ok((String::new(), String::new()));
    };
    Ok(template_of(&p))
}

async fn get_project<T: Transport>(
    transport: &T,
    project: &str,
) -> Result<wire::Project, AppError> {
    let resource = format!("projects/{}", encode_segment(project));
    get_json(
        transport,
        &Scope::Collection,
        &resource,
        &[("includeCapabilities", "true")],
    )
    .await
}

fn template_of(p: &wire::Project) -> (String, String) {
    let t = p
        .capabilities
        .as_ref()
        .and_then(|c| c.process_template.as_ref());
    t.map_or_else(Default::default, |t| {
        (
            t.template_type_id
                .as_deref()
                .unwrap_or_default()
                .trim()
                .to_ascii_lowercase(),
            t.template_name
                .as_deref()
                .unwrap_or_default()
                .trim()
                .to_string(),
        )
    })
}

/// Seen on Server 25H2: an XML project names its template, but gives no template id.
fn has_xml_model(p: &wire::Project) -> bool {
    let (id, name) = template_of(p);
    id.is_empty() && !name.is_empty()
}

/// Project property with the id of the template that created the project. It does not change when
/// the template is renamed or the project is customised.
const PROCESS_AT_CREATION: &str = "System.ProcessTemplateTypeAtCreation";

/// Empty when the server answers without a usable id. `Err`: sign-in, network and TLS errors,
/// so that the id is asked for again later.
async fn process_at_creation<T: Transport>(
    transport: &T,
    project_id: &str,
) -> Result<String, AppError> {
    let Some(project_id) = guid(project_id) else {
        return Ok(String::new());
    };
    let resource = format!("projects/{project_id}/properties");
    let query = [("keys", PROCESS_AT_CREATION)];
    let found = soft(async {
        let body = transport
            .get_preview(&Scope::Collection, &resource, &query)
            .await?;
        decode::<wire::List<wire::ProjectProperty>>(&body, &resource)
    })
    .await?;
    Ok(found
        .ok()
        .and_then(|l| l.value.into_iter().find(|p| p.name == PROCESS_AT_CREATION))
        .and_then(|p| guid(p.value.as_str()?))
        .unwrap_or_default())
}

pub async fn project_info<T: Transport>(
    transport: &T,
    project: &str,
) -> Result<ProjectInfo, AppError> {
    let project = project.trim();
    if project.is_empty() {
        return Err(AppError::new(ErrorCode::InvalidInput, "No project is set."));
    }
    let p = get_project(transport, project).await.map_err(|e| {
        if e.code == ErrorCode::NotFound {
            AppError::new(
                ErrorCode::NotFound,
                format!("Project {project} not found, or the account cannot see it."),
            )
        } else {
            e
        }
    })?;
    let (mut process_template_id, process_name) = template_of(&p);
    if has_xml_model(&p) {
        process_template_id = process_at_creation(transport, &p.id).await?;
    }
    Ok(ProjectInfo {
        id: p.id.trim().to_ascii_lowercase(),
        name: p.name,
        process_template_id,
        process_name,
    })
}

pub async fn list_teams<T: Transport>(
    transport: &T,
    project_id: &str,
) -> Result<Vec<TeamInfo>, AppError> {
    if project_id.trim().is_empty() {
        return Err(AppError::new(ErrorCode::InvalidInput, "No project is set."));
    }
    let project = encode_segment(project_id.trim());
    let teams_resource = format!("projects/{project}/teams");
    let project_resource = format!("projects/{project}");
    let (teams, default) = future::join(
        get_all_pages(transport, &teams_resource, |t: &wire::Team| t.id.clone()),
        soft(get_json::<wire::Project, _>(
            transport,
            &Scope::Collection,
            &project_resource,
            &[],
        )),
    )
    .await;
    let default = default?;
    let teams: Vec<wire::Team> = teams.map_err(|e| {
        // A 4xx refusal (not a parse failure) is "missing" when the server names the project
        // error or the project itself answers 404.
        let refused = e.code == ErrorCode::Unexpected && e.message.contains("(HTTP 4");
        let missing = e.code == ErrorCode::NotFound
            || (refused
                && (e.message.contains(PROJECT_MISSING)
                    || matches!(&default, Err(d) if d.code == ErrorCode::NotFound)));
        if missing {
            AppError::new(
                ErrorCode::NotFound,
                format!(
                    "Project {} not found, or the account cannot see it.",
                    project_id.trim()
                ),
            )
        } else {
            e
        }
    })?;
    let default_id = default.ok().and_then(|p| p.default_team).map(|t| t.id);
    let mut out: Vec<TeamInfo> = teams
        .into_iter()
        .map(|t| TeamInfo {
            is_default: default_id
                .as_deref()
                .is_some_and(|d| d.eq_ignore_ascii_case(&t.id)),
            id: t.id,
            name: t.name,
        })
        .collect();
    out.sort_by_key(|t| t.name.to_lowercase());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use serde_json::{json, Value};

    use super::*;
    use crate::azure_devops::transport::PostEndpoint;
    use crate::presets;

    const TYPE_FIELD: &str = "Ex.Type";
    const PARENT: &str = "Ex.Links.Up";
    const PARENT_OPP: &str = "Ex.Links.Down";

    #[derive(Default)]
    struct FakeTransport {
        gets: HashMap<(String, String), Result<Value, ErrorCode>>,
        links: Vec<(u32, u32)>,
        deps: Option<Vec<(u32, u32, &'static str)>>,
        item_types: HashMap<u32, String>,
        errors: HashMap<(String, String), AppError>,
        refused: Vec<&'static str>,
    }

    fn scope_key(s: &Scope) -> String {
        match s {
            Scope::Collection => "collection".into(),
            Scope::Project => "project".into(),
            Scope::Team(t) => format!("team:{t}"),
        }
    }

    impl FakeTransport {
        fn with(mut self, scope: Scope, resource: &str, body: Result<Value, ErrorCode>) -> Self {
            self.gets
                .insert((scope_key(&scope), resource.to_string()), body);
            self
        }
        fn fail(mut self, scope: Scope, resource: &str, err: AppError) -> Self {
            self.errors
                .insert((scope_key(&scope), resource.to_string()), err);
            self
        }
        fn link(mut self, child: (u32, &str), parent: (u32, &str)) -> Self {
            self.item_types.insert(child.0, child.1.into());
            self.item_types.insert(parent.0, parent.1.into());
            self.links.push((child.0, parent.0));
            self
        }
        fn deps(mut self, deps: &[(u32, u32, &'static str)]) -> Self {
            self.deps = Some(deps.to_vec());
            self
        }
    }

    impl Transport for FakeTransport {
        async fn get(
            &self,
            scope: &Scope,
            resource: &str,
            _query: &[(&str, &str)],
        ) -> Result<Vec<u8>, AppError> {
            let key = (scope_key(scope), resource.to_string());
            if let Some(e) = self.errors.get(&key) {
                return Err(e.clone());
            }
            match self.gets.get(&key) {
                Some(Ok(v)) => Ok(serde_json::to_vec(v).unwrap()),
                Some(Err(code)) => Err(AppError::new(*code, "synthetic failure")),
                None => Err(AppError::new(ErrorCode::NotFound, "not found")),
            }
        }

        async fn post(&self, endpoint: PostEndpoint, body: &Value) -> Result<Vec<u8>, AppError> {
            let v = match endpoint {
                PostEndpoint::Wiql => {
                    let q = body["query"].as_str().unwrap();
                    if !q.contains(&format!("'{PARENT}'")) {
                        assert!(q.contains(&format!("[Source].[{TYPE_FIELD}] IN (")), "{q}");
                        if let Some(r) = self.refused.iter().find(|r| q.contains(&format!("'{r}'")))
                        {
                            return Err(AppError::new(
                                ErrorCode::Unexpected,
                                format!("The server refused the request (HTTP 400): The value is not a valid name of Link Type. The error is caused by «'{r}'»."),
                            ));
                        }
                        let Some(deps) = &self.deps else {
                            return Err(AppError::new(ErrorCode::Server, "synthetic failure"));
                        };
                        let rels: Vec<Value> = deps
                            .iter()
                            .filter(|(_, _, rel)| q.contains(&format!("'{rel}'")))
                            .map(|(s, t, rel)| json!({ "rel": rel, "source": { "id": s }, "target": { "id": t } }))
                            .collect();
                        return Ok(
                            serde_json::to_vec(&json!({ "workItemRelations": rels })).unwrap()
                        );
                    }
                    let mut rels = vec![json!({ "target": { "id": 1 } })];
                    for &(c, p) in &self.links {
                        rels.push(
                            json!({ "rel": PARENT, "source": { "id": c }, "target": { "id": p } }),
                        );
                    }
                    json!({ "workItemRelations": rels })
                }
                PostEndpoint::WorkItemsBatch => {
                    assert_eq!(body["fields"][0], TYPE_FIELD);
                    let items: Vec<Value> = body["ids"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|id| {
                            let id = id.as_u64().unwrap() as u32;
                            json!({ "id": id, "fields": { TYPE_FIELD: self.item_types[&id] } })
                        })
                        .collect();
                    json!({ "count": items.len(), "value": items })
                }
            };
            Ok(serde_json::to_vec(&v).unwrap())
        }
    }

    const NOW: u64 = 1_700_000_000;

    fn target() -> Target {
        let connection = crate::domain::settings::Connection {
            server_url: "https://ado.example.com/tfs".into(),
            ..Default::default()
        };
        Target::new(connection, "Demo")
    }

    fn preset(id: &str, levels: &[&[&str]], extra: &[&str], points: &str) -> Profile {
        let s = |x: &str| x.to_string();
        let names: Vec<&str> = levels
            .iter()
            .flat_map(|l| l.iter().copied())
            .chain(extra.iter().copied())
            .collect();
        let mut p = presets::builtin().remove(0);
        p.id.clear();
        p.process_template_id.clear();
        p.name = format!("{id} (preset)");
        p.origin = ProfileOrigin::Preset { id: s(id) };
        p.levels = levels
            .iter()
            .map(|l| Level {
                name: l.join("+"),
                types: l.iter().map(|t| s(t)).collect(),
                id: None,
            })
            .collect();
        p.types = names
            .iter()
            .map(|n| TypeDef {
                name: s(n),
                color: String::new(),
                states: vec![],
            })
            .collect();
        p.hidden_types = vec![s("Leaf")];
        p.hidden_states.clear();
        p.blocked_states.clear();
        p.dependency_types.clear();
        p.links = LinkMap {
            parent: s(PARENT),
            dependencies: vec![DependencyLink {
                forward: s("Ex.Links.After"),
                reverse: s("Ex.Links.Before"),
            }],
        };
        let f = &mut p.fields;
        f.item_type = s(TYPE_FIELD);
        f.points = Some(s(points));
        f.blocked_reason = Some(s("Ex.Why"));
        f.external_owner = Some(s("Ex.Owner"));
        f.changed_date = Some(s("Ex.Changed"));
        f.closed_date = Some(s("Ex.Closed"));
        f.backlog_rank = Some(s("Ex.Order"));
        p
    }

    fn presets() -> Vec<Profile> {
        vec![
            preset("other", &[&["Omega"], &["Leaf"]], &[], "Ex.Size"),
            preset(
                "close",
                &[&["Alpha"], &["Beta"], &["Gamma"], &["Leaf"]],
                &[],
                "Ex.Points",
            ),
        ]
    }

    fn base() -> FakeTransport {
        let state = |n: &str, c: &str| json!({ "name": n, "category": c, "color": "AAAAAA" });
        let system = presets::builtin().remove(0).fields;
        let field_list: Vec<Value> = [
            system.id.as_str(),
            &system.project,
            &system.title,
            TYPE_FIELD,
            &system.state,
            &system.iteration,
            &system.tags,
            &system.assignee,
            "Ex.Size",
            "Ex.Effort",
            "Ex.Changed",
            "Ex.Closed",
            "Ex.Rank",
            "Ex.Order",
            "Ex.Why",
            "Ex.Owner",
        ]
        .iter()
        .map(|r| json!({ "name": r, "referenceName": r }))
        .collect();
        FakeTransport::default()
            .with(
                Scope::Project,
                "wit/workitemtypes",
                Ok(json!({ "count": 6, "value": [
                    { "name": "Alpha", "color": "111111", "states": [state("Open", "Proposed"), state("Done", "Completed")] },
                    { "name": "Beta", "color": "222222", "states": [state("Open", "Proposed"), state("Doing", "InProgress")] },
                    { "name": "Gamma", "color": "333333", "states": [] },
                    { "name": "Delta", "color": "444444", "states": [state("Open", "Proposed")] },
                    { "name": "Leaf", "color": "555555", "states": [state("Open", "Proposed")] },
                    { "name": "Retired", "isDisabled": true, "states": [] }
                ]})),
            )
            .with(
                Scope::Project,
                "wit/workitemtypes/Gamma/states",
                Ok(json!({ "value": [state("Open", "Proposed"), state("Shut", "Removed")] })),
            )
            .with(
                Scope::Project,
                "wit/fields",
                Ok(json!({ "value": field_list })),
            )
            .with(
                Scope::Collection,
                "wit/workitemrelationtypes",
                Ok(json!({ "value": [
                    { "name": "Up", "referenceName": PARENT, "attributes": { "usage": "workItemLink", "topology": "tree", "isForward": false, "oppositeEndReferenceName": PARENT_OPP } },
                    { "name": "Down", "referenceName": PARENT_OPP, "attributes": { "usage": "workItemLink", "topology": "tree", "isForward": true, "oppositeEndReferenceName": PARENT } },
                    { "name": "Blocked by", "referenceName": "Ex.Dep.Back", "attributes": { "usage": "workItemLink", "topology": "dependency", "isForward": false, "oppositeEndReferenceName": "Ex.Dep.Ahead" } },
                    { "name": "Blocks", "referenceName": "Ex.Dep.Ahead", "attributes": { "usage": "workItemLink", "topology": "dependency", "isForward": true, "oppositeEndReferenceName": "Ex.Dep.Back" } },
                    { "name": "Off", "referenceName": "Ex.Dep.Off", "attributes": { "usage": "workItemLink", "topology": "dependency", "enabled": false } },
                    { "name": "Checked by", "referenceName": "Ex.Check.By", "attributes": { "usage": "workItemLink", "topology": "dependency", "isForward": true, "oppositeEndReferenceName": "Ex.Check.Of" } },
                    { "name": "Checks", "referenceName": "Ex.Check.Of", "attributes": { "usage": "workItemLink", "topology": "dependency", "isForward": false, "oppositeEndReferenceName": "Ex.Check.By" } },
                    { "name": "Hyperlink", "referenceName": "Ex.Url", "attributes": { "usage": "resourceLink" } }
                ]})),
            )
            .link((10, "Beta"), (1, "Alpha"))
            .link((20, "Gamma"), (10, "Beta"))
            .link((21, "Delta"), (10, "Beta"))
            .link((22, "Gamma"), (1, "Alpha"))
            .link((30, "Leaf"), (20, "Gamma"))
            .deps(&[(20, 21, "Ex.Dep.Ahead"), (21, 22, "Ex.Links.After")])
    }

    fn with_backlog(t: FakeTransport) -> FakeTransport {
        t.with(
            Scope::Collection,
            "projects/Demo",
            Ok(json!({
                "id": "p1", "name": "Demo", "defaultTeam": { "id": "t1", "name": "Demo Team" },
                "capabilities": { "processTemplate": { "templateName": "Ex", "templateTypeId": "x1" } },
            })),
        )
        .with(
            Scope::Team("Demo Team".into()),
            "work/backlogconfiguration",
            Ok(backlog_json()),
        )
    }

    fn backlog_json() -> Value {
        let level = |name: &str, rank: i32, types: &[&str], hidden: bool| {
            json!({ "name": name, "rank": rank, "isHidden": hidden,
                    "workItemTypes": types.iter().map(|t| json!({ "name": t })).collect::<Vec<_>>() })
        };
        json!({
            "portfolioBacklogs": [
                level("Betas", 2, &["Beta"], false),
                level("Hidden", 5, &["Omega"], true),
                level("Alphas", 3, &["Alpha", "Retired"], false)
            ],
            "requirementBacklog": level("Gammas", 1, &["Gamma", "Delta"], false),
            "taskBacklog": level("Leaves", 0, &["Leaf"], false),
            "workItemTypeMappedStates": [
                { "workItemTypeName": "Beta", "states": { "Doing": "Resolved", "Parked": "Proposed" } }
            ],
            "backlogFields": { "typeFields": { "Effort": "Ex.Effort", "Order": "Ex.Rank" } }
        })
    }

    fn level_types(d: &Detection) -> Vec<Vec<&str>> {
        d.profile
            .levels
            .iter()
            .map(|l| l.types.iter().map(String::as_str).collect())
            .collect()
    }

    fn has_note(d: &Detection, severity: NoteSeverity, text: &str) -> bool {
        d.notes
            .iter()
            .any(|n| n.severity == severity && n.message.contains(text))
    }

    #[tokio::test]
    async fn backlog_configuration_gives_levels_states_fields_and_links() {
        let d = detect(&with_backlog(base()), &target(), &presets(), || NOW)
            .await
            .unwrap();
        let p = &d.profile;
        assert_eq!(p.name, "Detected from Demo");
        assert!(matches!(p.origin, ProfileOrigin::Detected { at } if at == NOW));
        assert_eq!(
            level_types(&d),
            vec![
                vec!["Alpha"],
                vec!["Beta"],
                vec!["Gamma", "Delta"],
                vec!["Leaf"]
            ]
        );
        assert_eq!(p.levels[0].name, "Alphas");
        assert!(p.types.iter().all(|t| t.name != "Retired"));
        assert_eq!(p.category_of("Gamma", "Shut"), Some(StateCategory::Removed));
        assert_eq!(
            p.category_of("Beta", "Doing"),
            Some(StateCategory::Resolved)
        );
        assert_eq!(
            p.category_of("Beta", "Parked"),
            Some(StateCategory::Proposed)
        );
        assert_eq!(p.types[0].color, "111111");
        assert_eq!(p.fields.item_type, TYPE_FIELD);
        assert_eq!(p.fields.points.as_deref(), Some("Ex.Effort"));
        assert_eq!(p.fields.priority, None);
        assert_eq!(p.fields.changed_date.as_deref(), Some("Ex.Changed"));
        assert_eq!(p.fields.closed_date.as_deref(), Some("Ex.Closed"));
        assert_eq!(p.fields.state_change_date, None);
        assert_eq!(p.fields.activated_date, None);
        assert_eq!(p.fields.target_date, None);
        assert_eq!(p.fields.backlog_rank.as_deref(), Some("Ex.Rank"));
        assert_eq!(p.fields.blocked_reason, None);
        assert_eq!(p.fields.external_owner, None);
        assert!(p.blocked_states.is_empty() && p.dependency_types.is_empty());
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "No known field on the server for: state change date, activated date, target date;"
        ));
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "Blocked reason, external owner"
        ));
        assert_eq!(p.links.parent, PARENT);
        assert_eq!(
            p.links.dependencies,
            vec![DependencyLink {
                forward: "Ex.Dep.Ahead".into(),
                reverse: "Ex.Dep.Back".into()
            }]
        );
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "in use between items on the levels: Ex.Dep.Ahead (1)"
        ));
        assert!(has_note(&d, NoteSeverity::Info, "left out: Ex.Check.By."));
        assert_eq!(p.hidden_types, vec!["Leaf".to_string()]);
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "Levels from the backlog configuration"
        ));
        assert!(d.team_hidden_types.is_empty());
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "Closest preset: close (preset)"
        ));
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "skip a level: Gamma under Alpha (1 link)"
        ));
        let kind = |text: &str| {
            d.notes
                .iter()
                .find(|n| n.message.contains(text))
                .map(|n| n.kind)
        };
        assert_eq!(
            kind("Blocked reason, external owner"),
            Some(NoteKind::NotDetected)
        );
        assert_eq!(kind("skip a level"), Some(NoteKind::Warning));
        assert_eq!(kind("Closest preset"), Some(NoteKind::Info));
        assert_eq!(d.closest_preset.as_deref(), Some("close"));
        let targets = |text: &str| {
            d.notes
                .iter()
                .find(|n| n.message.contains(text))
                .map(|n| n.targets.clone())
        };
        assert_eq!(
            targets("Blocked reason, external owner"),
            Some(vec![
                field(OptionalField::BlockedReason),
                field(OptionalField::ExternalOwner),
                NoteTarget::BlockedStates,
                NoteTarget::DependencyTypes,
            ])
        );
        assert_eq!(targets("skip a level"), Some(vec![NoteTarget::Levels]));
        assert_eq!(targets("Closest preset"), Some(vec![]));
    }

    #[tokio::test]
    async fn the_starting_point_holds_the_process_and_nothing_of_the_team() {
        let mut backlog = backlog_json();
        backlog["portfolioBacklogs"][0]["id"] = json!("Ex.Betas");
        backlog["portfolioBacklogs"][1]["workItemTypes"] = json!([]);
        let route = "work/backlogconfiguration";
        // The team puts Delta on a level, the process does not.
        let mut process = backlog.clone();
        process["requirementBacklog"]["workItemTypes"] = json!([{ "name": "Gamma" }]);
        let t = with_backlog(base())
            .with(Scope::Team("Demo Team".into()), route, Ok(backlog.clone()))
            .with(Scope::Project, route, Ok(process));
        let d = detect(&t, &target(), &presets(), || NOW).await.unwrap();
        // The profile takes only the level of Delta from the team.
        assert_eq!(level_types(&d)[2], ["Gamma", "Delta"]);
        assert_eq!(d.profile.levels.len(), 4);
        assert_eq!(d.profile.levels[1].id.as_deref(), Some("Ex.Betas"));
        let start = serde_json::to_value(d.profile.starting_point).unwrap();
        assert_eq!(
            start,
            json!({
                "types": [
                    { "name": "Alpha", "states": [{ "name": "Open", "category": "proposed" }, { "name": "Done", "category": "completed" }] },
                    { "name": "Beta", "states": [{ "name": "Open", "category": "proposed" }, { "name": "Doing", "category": "resolved" }, { "name": "Parked", "category": "proposed" }] },
                    { "name": "Gamma", "states": [{ "name": "Open", "category": "proposed" }, { "name": "Shut", "category": "removed" }] },
                    { "name": "Delta", "states": [{ "name": "Open", "category": "proposed" }] },
                    { "name": "Leaf", "states": [{ "name": "Open", "category": "proposed" }] }
                ],
                "levels": [
                    { "name": "Hidden", "types": [] },
                    { "name": "Alphas", "types": ["Alpha"] },
                    { "name": "Betas", "types": ["Beta"], "id": "Ex.Betas" },
                    { "name": "Gammas", "types": ["Gamma"] },
                    { "name": "Leaves", "types": ["Leaf"] }
                ],
                "dependencies": [{ "forward": "Ex.Dep.Ahead", "reverse": "Ex.Dep.Back" }],
                "link_types": [
                    { "forward": "Ex.Dep.Ahead", "reverse": "Ex.Dep.Back" },
                    { "forward": "Ex.Check.By", "reverse": "Ex.Check.Of" }
                ],
                "fields": { "points": "Ex.Effort", "changed_date": "Ex.Changed", "closed_date": "Ex.Closed", "backlog_rank": "Ex.Rank" }
            })
        );

        // Now the process does so too.
        let t = t.with(Scope::Project, route, Ok(backlog));
        let d = detect(&t, &target(), &presets(), || NOW).await.unwrap();
        let levels = d.profile.starting_point.unwrap().levels.unwrap();
        assert_eq!(levels[3].types, ["Gamma", "Delta"]);
    }

    #[tokio::test]
    async fn a_level_that_the_team_hides_stays_in_the_profile() {
        let route = "work/backlogconfiguration";
        let mut backlog = backlog_json();
        backlog["portfolioBacklogs"][2]["isHidden"] = json!(true);
        backlog["taskBacklog"]["isHidden"] = json!(true);
        let hides = with_backlog(base()).with(Scope::Team("Demo Team".into()), route, Ok(backlog));
        let read = |t: FakeTransport| async move {
            detect(&t, &target(), &presets(), || NOW).await.unwrap()
        };
        let all = read(with_backlog(base())).await;
        let some = read(hides).await;
        assert_eq!(some.profile, all.profile);
        assert_eq!(some.team_hidden_types, ["Alpha", "Leaf"]);
        let note = "Levels that the default team hides: Alphas, Leaves.";
        assert!(has_note(&some, NoteSeverity::Info, note));

        // A team that shows nothing says nothing about the levels.
        let mut nothing = backlog_json();
        nothing["portfolioBacklogs"] = json!([]);
        nothing["requirementBacklog"]["isHidden"] = json!(true);
        nothing["taskBacklog"]["isHidden"] = json!(true);
        let t = with_backlog(base()).with(Scope::Team("Demo Team".into()), route, Ok(nothing));
        let none = read(t).await;
        assert!(none.team_hidden_types.is_empty() && !none.profile.levels.is_empty());
    }

    #[tokio::test]
    async fn only_the_default_team_decides_which_levels_are_hidden() {
        let route = "work/backlogconfiguration";
        let mut hides = backlog_json();
        hides["portfolioBacklogs"][2]["isHidden"] = json!(true);
        let xml = json!({
            "id": "p1", "name": "Demo", "defaultTeam": { "id": "t1", "name": "Demo Team" },
            "capabilities": { "processTemplate": { "templateName": "Ex" } },
        });
        for is_xml in [false, true] {
            let server = |default: Result<Value, ErrorCode>, crew: Value| {
                let t = with_backlog(base())
                    .with(Scope::Team("Demo Team".into()), route, default)
                    .with(Scope::Team("Crew".into()), route, Ok(crew))
                    .with(Scope::Project, route, Ok(backlog_json()));
                match is_xml {
                    true => t.with(Scope::Collection, "projects/Demo", Ok(xml.clone())),
                    false => t,
                }
            };
            let read = async |t: FakeTransport, team: &str| {
                let mut target = target();
                target.team = team.into();
                let detected = detect(&t, &target, &presets(), || NOW).await.unwrap();
                let checked = check(&t, &target, &presets(), || NOW).await.unwrap();
                // Else the check asks right after the first save.
                assert_eq!(checked.team_hidden_types, detected.team_hidden_types);
                detected.team_hidden_types
            };
            let shows = backlog_json();
            let there = read(server(Ok(hides.clone()), shows.clone()), "Crew").await;
            assert_eq!(there, ["Alpha"], "xml: {is_xml}");
            let back = read(server(Ok(shows), hides.clone()), "Crew").await;
            assert!(back.is_empty(), "xml: {is_xml}");
            let unread = read(server(Err(ErrorCode::Server), hides.clone()), "Crew").await;
            assert!(unread.is_empty(), "xml: {is_xml}");
            let same = read(server(Ok(hides.clone()), backlog_json()), "Demo Team").await;
            assert_eq!(same, ["Alpha"], "xml: {is_xml}");
        }
    }

    #[tokio::test]
    async fn a_check_reads_the_same_process_without_a_query() {
        let route = "work/backlogconfiguration";
        let mut backlog = backlog_json();
        backlog["portfolioBacklogs"][2]["isHidden"] = json!(true);
        let server = || {
            let mut t = with_backlog(base())
                .with(Scope::Team("Demo Team".into()), route, Ok(backlog.clone()))
                .with(Scope::Project, route, Ok(backlog_json()));
            t.deps = None;
            t
        };
        let read = async |t: &FakeTransport| {
            let mut target = target();
            // Another team that hides nothing: a person chose it.
            target.team = "Data".into();
            check(t, &target, &presets(), || NOW).await.unwrap()
        };
        let detected = detect(&server(), &target(), &presets(), || NOW).await;
        let detected = detected.unwrap();
        let checked = read(&server()).await;
        assert_eq!(checked.team_hidden_types, ["Alpha"]);
        assert!(checked.notes.is_empty());
        // As Azure DevOps shows them, in both directions.
        for found in [&detected, &checked] {
            let name = |r: &str| found.link_names.get(r).map(String::as_str);
            assert_eq!(name("Ex.Dep.Ahead"), Some("Blocks"));
            assert_eq!(name("Ex.Dep.Back"), Some("Blocked by"));
        }
        let [all, now] = [&detected, &checked].map(|d| d.profile.starting_point.clone().unwrap());
        assert_eq!(now.dependencies, None);
        assert_eq!(
            now,
            ProcessShape {
                dependencies: None,
                ..all.clone()
            }
        );
        assert_eq!(checked.profile.types, detected.profile.types);

        // The default team cannot be read, so nothing is known about what it hides.
        let team = Scope::Team("Demo Team".into());
        let t = server().with(team.clone(), route, Err(ErrorCode::Server));
        let part = read(&t).await;
        assert!(part.team_hidden_types.is_empty());
        assert_eq!(part.profile.starting_point.unwrap().levels, all.levels);

        // No level is made up from other answers.
        let t = t.with(Scope::Project, route, Err(ErrorCode::Forbidden));
        let part = read(&t).await.profile;
        assert!(part.levels.is_empty());
        assert_eq!(part.starting_point.unwrap().levels, None);
    }

    #[tokio::test]
    async fn the_starting_point_leaves_out_what_could_not_be_read() {
        let mut t =
            with_backlog(base()).with(Scope::Project, "wit/fields", Err(ErrorCode::Forbidden));
        let odd = json!({ "value": [{ "name": "Shut", "category": "Later" }] });
        t = t.with(Scope::Project, "wit/workitemtypes/Gamma/states", Ok(odd));
        t.deps = None;
        let d = detect(&t, &target(), &presets(), || NOW).await.unwrap();
        assert_eq!(d.profile.levels.len(), 4);
        let start = d.profile.starting_point.unwrap();
        assert_eq!(start.types.len(), 5);
        // The guessed category stays in the profile, with its note.
        assert_eq!(d.profile.types[2].states.len(), 1);
        let unread = start.types.iter().filter(|t| t.states.is_empty());
        assert_eq!(unread.map(|t| &t.name).collect::<Vec<_>>(), ["Gamma"]);
        // The backlog configuration without a team is not there.
        assert_eq!(
            (start.levels, start.dependencies, start.fields),
            (None, None, None)
        );
    }

    #[tokio::test]
    async fn team_without_backlog_iteration_uses_the_default_team() {
        let t = base()
            .fail(
                Scope::Team("New Team".into()),
                "work/backlogconfiguration",
                AppError::new(
                    ErrorCode::Server,
                    "The server failed to answer (HTTP 500): TF400497: The backlog iteration \
                     path that you specified is no longer valid.",
                ),
            )
            .with(
                Scope::Project,
                "work/backlogconfiguration",
                Ok(backlog_json()),
            );
        let mut target = target();
        target.team = "New Team".into();
        let d = detect(&t, &target, &presets(), || NOW).await.unwrap();
        assert_eq!(level_types(&d)[0], vec!["Alpha"]);
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "Team New Team has no backlog iteration set: open its settings in Azure DevOps."
        ));
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "Backlog configuration of the project's default team."
        ));
    }

    #[tokio::test]
    async fn type_categories_when_backlog_is_forbidden() {
        let cat = |r: &str, types: &[&str]| {
            json!({ "name": r, "referenceName": r,
                    "workItemTypes": types.iter().map(|t| json!({ "name": t })).collect::<Vec<_>>() })
        };
        let t = base()
            .with(
                Scope::Project,
                "work/backlogconfiguration",
                Err(ErrorCode::Forbidden),
            )
            .with(
                Scope::Project,
                "wit/workitemtypecategories",
                Ok(json!({ "value": [
                    cat("Cat.Low", &["Gamma", "Delta"]),
                    cat("Cat.Top", &["Alpha"]),
                    cat("Cat.Mid", &["Beta"]),
                    cat("Cat.Leaf", &["Leaf"])
                ]})),
            );
        let d = detect(&t, &target(), &presets(), || NOW).await.unwrap();
        assert_eq!(
            level_types(&d),
            vec![
                vec!["Alpha"],
                vec!["Beta"],
                vec!["Gamma", "Delta"],
                vec!["Leaf"]
            ]
        );
        assert_eq!(d.profile.levels[2].name, "Cat.Low");
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "backlog configuration is unavailable"
        ));
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "Levels from type categories"
        ));
        assert_eq!(d.profile.fields.points.as_deref(), Some("Ex.Size"));
        assert_eq!(d.profile.fields.backlog_rank.as_deref(), Some("Ex.Order"));
    }

    #[tokio::test]
    async fn parent_links_when_categories_are_missing() {
        let d = detect(&base(), &target(), &presets(), || NOW)
            .await
            .unwrap();
        assert_eq!(
            level_types(&d),
            vec![
                vec!["Alpha"],
                vec!["Beta"],
                vec!["Delta", "Gamma"],
                vec!["Leaf"]
            ]
        );
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "Type categories are unavailable"
        ));
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "Levels inferred from parent links"
        ));
    }

    #[tokio::test]
    async fn closest_preset_as_last_resort_and_preset_dependency_pairs() {
        let mut t = base().with(
            Scope::Collection,
            "wit/workitemrelationtypes",
            Ok(json!({ "value": [
                { "name": "Up", "referenceName": PARENT, "attributes": { "topology": "tree" } },
                { "name": "After", "referenceName": "Ex.Links.After", "attributes": { "topology": "dependency" } },
                { "name": "Before", "referenceName": "Ex.Links.Before", "attributes": { "topology": "dependency" } }
            ]})),
        );
        t.links.clear();
        let d = detect(&t, &target(), &presets(), || NOW).await.unwrap();
        assert_eq!(
            level_types(&d),
            vec![vec!["Alpha"], vec!["Beta"], vec!["Gamma"], vec!["Leaf"]]
        );
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "Levels taken from close (preset)"
        ));
        assert!(has_note(&d, NoteSeverity::Info, "No parent links found"));
        assert_eq!(
            d.profile.links.dependencies,
            vec![DependencyLink {
                forward: "Ex.Links.After".into(),
                reverse: "Ex.Links.Before".into()
            }]
        );
        assert!(has_note(&d, NoteSeverity::Warning, "cannot be paired"));
    }

    #[tokio::test]
    async fn dependency_links_that_cannot_be_counted_fall_back_to_preset_pairs() {
        let mut t = with_backlog(base()).with(
            Scope::Collection,
            "wit/workitemrelationtypes",
            Ok(json!({ "value": [
                { "name": "Up", "referenceName": PARENT, "attributes": { "topology": "tree" } },
                { "name": "After", "referenceName": "Ex.Links.After", "attributes": { "topology": "dependency", "isForward": true, "oppositeEndReferenceName": "Ex.Links.Before" } },
                { "name": "Before", "referenceName": "Ex.Links.Before", "attributes": { "topology": "dependency", "isForward": false, "oppositeEndReferenceName": "Ex.Links.After" } },
                { "name": "Checked by", "referenceName": "Ex.Check.By", "attributes": { "topology": "dependency", "isForward": true, "oppositeEndReferenceName": "Ex.Check.Of" } },
                { "name": "Checks", "referenceName": "Ex.Check.Of", "attributes": { "topology": "dependency", "isForward": false, "oppositeEndReferenceName": "Ex.Check.By" } }
            ]})),
        );
        t.deps = None;
        let d = detect(&t, &target(), &presets(), || NOW).await.unwrap();
        assert_eq!(
            d.profile.links.dependencies,
            vec![DependencyLink {
                forward: "Ex.Links.After".into(),
                reverse: "Ex.Links.Before".into()
            }]
        );
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "kept the link types a preset lists: Ex.Links.After; left out: Ex.Check.By."
        ));
    }

    fn with_far_pair(t: FakeTransport, remote: bool) -> FakeTransport {
        let mut rels = t.gets[&(
            "collection".to_string(),
            "wit/workitemrelationtypes".to_string(),
        )]
            .clone()
            .unwrap();
        let far = |name: &str, r: &str, fwd: bool, opp: &str| {
            let mut a = json!({ "usage": "workItemLink", "topology": "dependency", "isForward": fwd, "oppositeEndReferenceName": opp });
            if remote {
                a["remote"] = json!(true);
            }
            json!({ "name": name, "referenceName": r, "attributes": a })
        };
        let list = rels["value"].as_array_mut().unwrap();
        list.push(far("Feeds", "Ex.Far.Ahead", true, "Ex.Far.Back"));
        list.push(far("Fed by", "Ex.Far.Back", false, "Ex.Far.Ahead"));
        t.with(Scope::Collection, "wit/workitemrelationtypes", Ok(rels))
    }

    #[tokio::test]
    async fn remote_link_types_are_not_dependency_candidates() {
        let mut t = with_far_pair(with_backlog(base()), true);
        t.refused = vec!["Ex.Far.Ahead", "Ex.Far.Back"];
        let d = detect(&t, &target(), &presets(), || NOW).await.unwrap();
        assert_eq!(
            d.profile.links.dependencies,
            vec![DependencyLink {
                forward: "Ex.Dep.Ahead".into(),
                reverse: "Ex.Dep.Back".into()
            }]
        );
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "2 dependency link type pair(s) on the server."
        ));
        assert!(!d.notes.iter().any(|n| n.message.contains("Ex.Far")));
    }

    #[tokio::test]
    async fn a_link_type_the_count_query_is_refused_for_is_skipped() {
        let mut t = with_far_pair(with_backlog(base()), false);
        t.refused = vec!["Ex.Far.Ahead"];
        let d = detect(&t, &target(), &presets(), || NOW).await.unwrap();
        assert_eq!(
            d.profile.links.dependencies,
            vec![DependencyLink {
                forward: "Ex.Dep.Ahead".into(),
                reverse: "Ex.Dep.Back".into()
            }]
        );
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "The server refused to count links of these dependency link types, left out: Ex.Far.Ahead."
        ));
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "in use between items on the levels: Ex.Dep.Ahead (1)"
        ));
        assert!(!has_note(&d, NoteSeverity::Warning, "could not be counted"));
    }

    fn with_flag_fields(flag: Option<&str>, type_fields: &[(&str, &[&str])]) -> FakeTransport {
        let system = presets::builtin().remove(0).fields;
        let mut fields: Vec<Value> = [
            system.id.as_str(),
            &system.project,
            &system.title,
            TYPE_FIELD,
            &system.state,
            &system.iteration,
            &system.tags,
            &system.assignee,
        ]
        .iter()
        .map(|r| json!({ "name": r, "referenceName": r, "type": "string" }))
        .collect();
        fields.extend([
            json!({ "name": "Why it waits", "referenceName": "Ex.Reason", "type": "string" }),
            json!({ "name": "Notes", "referenceName": "Ex.Notes", "type": "html" }),
            json!({ "name": "Count", "referenceName": "Ex.Count", "type": "integer" }),
            json!({ "name": "Stock text", "referenceName": "Microsoft.Ex.Text", "type": "plainText" }),
            json!({ "name": "Untyped", "referenceName": "Ex.Untyped" }),
        ]);
        if let Some(f) = flag {
            fields.push(json!({ "name": "Stuck", "referenceName": f, "type": "string" }));
        }
        let types: Vec<Value> = ["Alpha", "Beta", "Gamma", "Delta", "Leaf", "Loose"]
            .iter()
            .map(|t| {
                let used: Vec<Value> = type_fields
                    .iter()
                    .filter(|(n, _)| n == t)
                    .flat_map(|(_, fs)| fs.iter().map(|f| json!({ "referenceName": f })))
                    .collect();
                let states = [json!({ "name": "Open", "category": "Proposed" })];
                json!({ "name": t, "states": states, "fields": used })
            })
            .collect();
        with_backlog(base())
            .with(Scope::Project, "wit/fields", Ok(json!({ "value": fields })))
            .with(
                Scope::Project,
                "wit/workitemtypes",
                Ok(json!({ "value": types })),
            )
    }

    #[tokio::test]
    async fn blocked_flag_when_listed_and_used_by_a_level_type() {
        let mut presets = presets();
        presets[1].fields.blocked_flag = Some("Ex.Blocked".into());
        let flag = field(OptionalField::BlockedFlag);
        let flag_note = |d: &Detection| {
            d.notes
                .iter()
                .find(|n| n.targets == [flag])
                .map(|n| (n.kind, n.message.clone()))
        };
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();

        let t = with_flag_fields(Some("Ex.Blocked"), &[("Beta", &["Ex.Blocked"])]);
        let d = detect(&t, &target(), &presets, || NOW).await.unwrap();
        assert_eq!(d.profile.fields.blocked_flag.as_deref(), Some("Ex.Blocked"));
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "Blocked flag field: Ex.Blocked."
        ));
        assert_eq!(
            d.custom_text_fields,
            names(&["Ex.Type", "Ex.Notes", "Ex.Blocked", "Ex.Reason"])
        );

        let t = with_flag_fields(Some("Ex.Blocked"), &[("Loose", &["Ex.Blocked"])]);
        let d = detect(&t, &target(), &presets, || NOW).await.unwrap();
        assert_eq!(d.profile.fields.blocked_flag, None);
        let (kind, message) = flag_note(&d).unwrap();
        assert_eq!(kind, NoteKind::NotDetected);
        assert!(
            message.contains("no type of the levels uses it"),
            "{message}"
        );

        let t = with_flag_fields(Some("Ex.Blocked"), &[]);
        let d = detect(&t, &target(), &presets, || NOW).await.unwrap();
        assert_eq!(d.profile.fields.blocked_flag.as_deref(), Some("Ex.Blocked"));
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "did not say which types use it"
        ));

        let t = with_flag_fields(None, &[("Beta", &["Ex.Other"])]);
        let d = detect(&t, &target(), &presets, || NOW).await.unwrap();
        assert_eq!(d.profile.fields.blocked_flag, None);
        assert_eq!(flag_note(&d).unwrap().0, NoteKind::NotDetected);
        assert_eq!(
            d.custom_text_fields,
            names(&["Ex.Type", "Ex.Notes", "Ex.Reason"])
        );
    }
}
