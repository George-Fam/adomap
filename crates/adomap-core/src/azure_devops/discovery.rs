//! Process discovery (wave 1, `discovery` worker). Fallback chain: backlog configuration,
//! type categories, levels inferred from parent links (`domain::infer`), then the closest
//! preset. Each fallback and each mismatch becomes a `DetectionNote`; nothing is hard-coded.
//! Also the projects of a collection with their process, and the teams of a project
//! (`list_projects`, `project_info`, `list_teams`).
//!
//! Dependency links: every enabled work item link pair with the `dependency` topology is a
//! candidate (a server has several, e.g. for test cases), and only the candidates that link at
//! least two items of the levels' types in the project are kept. Remote (cross-organization)
//! link types, which Services lists and WIQL link queries reject, are never candidates. When
//! the count query is refused for one link type it names, it is retried without that type (a
//! few times); when the links cannot be counted, the candidates a preset lists are kept.
//!
//! Type, state, field and link names come from the server or from the presets (data). The only
//! literals are REST API vocabulary: state category names, the `Effort` and `Order` backlog
//! field roles, the `dependency` topology, the `workItemLink` usage, the WIQL link type
//! pseudo-field, the text field types and the stock field namespaces (to tell custom text fields).
use std::collections::{BTreeMap, BTreeSet};

use futures_util::{future, stream, StreamExt, TryStreamExt};
use serde::de::DeserializeOwned;

use crate::domain::dto::{ProjectInfo, TeamInfo};
use crate::domain::error::{AppError, ErrorCode};
use crate::domain::infer::{check_levels, infer_levels, ParentPair};
use crate::domain::profile::{
    DependencyLink, Detection, DetectionNote, FieldMap, Level, LinkMap, NoteKind, NoteSeverity,
    NoteTarget, OptionalField, Profile, ProfileOrigin, StateDef, TypeDef, PROFILE_FORMAT,
};
use crate::domain::settings::{encode_segment, Target};
use crate::domain::work_item::StateCategory;

use super::transport::{Scope, Transport};
use super::wiql::{self, decode, field as wiql_field, quote as wiql_quote};
use super::wire;

/// Most dependency link types left out of the counting query after the server refused them.
const MAX_SKIPPED_LINK_TYPES: usize = 3;
/// Most parent links read to infer or cross-check levels.
const LINK_SAMPLE_CAP: usize = 2000;
/// `backlogFields.typeFields` role of the field the backlog uses as effort (points).
const EFFORT_ROLE: &str = "Effort";
/// `backlogFields.typeFields` role of the field that orders the backlog (rank).
const ORDER_ROLE: &str = "Order";
/// Relation type topology of predecessor/successor links.
const DEPENDENCY_TOPOLOGY: &str = "dependency";
/// Relation type usage of links between work items.
const WORK_ITEM_LINK_USAGE: &str = "workItemLink";
/// WIQL pseudo-field holding a link's type in `FROM WorkItemLinks` queries.
const WIQL_LINK_TYPE: &str = "System.Links.LinkType";

/// The reference names of the project's fields: one `GET wit/fields`. Detection reads it, and
/// the hosts read it on load to fill new optional fields of a saved profile
/// (`profile_rules::fill_new_fields`).
pub async fn field_names<T: Transport>(transport: &T) -> Result<BTreeSet<String>, AppError> {
    Ok(list_fields(transport)
        .await?
        .into_iter()
        .map(|f| f.reference_name)
        .collect())
}

/// The project's fields with their type: one `GET wit/fields`.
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

/// The reference names of the custom text fields among `fields`, by display name: fields of a
/// text type (`TEXT_FIELD_TYPES`) outside the stock namespaces (`STOCK_FIELD_NAMESPACES`).
/// Decided from the field metadata only, never from a field's name.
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
    let mut notes = Notes::default();

    // Types first: required, and a wrong project fails here with the server's error.
    let (mut types, type_fields) = load_types(transport, &mut notes).await?;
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

    let backlog = load_backlog(transport, target, &mut notes).await?;
    let sample = match soft(sample_parent_pairs(
        transport,
        &preset.fields,
        &links.parent,
        parent_opposite.as_deref(),
    ))
    .await?
    {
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

    // Levels: backlog configuration, type categories, parent links, closest preset.
    let mut levels = Vec::new();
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
        apply_mapped_states(&mut types, &cfg.work_item_type_mapped_states, &mut notes);
    }
    if levels.is_empty() {
        levels = category_levels(transport, &types, pairs, preset, &mut notes).await?;
    }
    if levels.is_empty() {
        levels = keep_known(infer_levels(pairs), &known);
        if !levels.is_empty() {
            notes.warn(
                &[NoteTarget::Levels],
                "Levels inferred from parent links in the data; review them.",
            );
        }
    }
    if levels.is_empty() {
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

    links.dependencies = used_dependencies(
        transport,
        &preset.fields,
        std::mem::take(&mut links.dependencies),
        &levels,
        presets,
        &mut notes,
    )
    .await?;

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
        },
        notes: notes.0,
        closest_preset: closest,
        custom_text_fields: custom_text,
        server_fields: server_fields.map(Vec::from_iter).unwrap_or_default(),
    })
}

#[derive(Default)]
struct Notes(Vec<DetectionNote>);

impl Notes {
    /// What was used or found; about no part of the profile to review.
    fn info(&mut self, message: impl Into<String>) {
        self.push(
            NoteSeverity::Info,
            NoteKind::Info,
            Vec::new(),
            message.into(),
        );
    }
    /// A fallback or a mismatch, about the parts of the profile in `targets` (first: where to look).
    fn warn(&mut self, targets: &[NoteTarget], message: impl Into<String>) {
        self.push(
            NoteSeverity::Warning,
            NoteKind::Warning,
            targets.to_vec(),
            message.into(),
        );
    }
    /// Something left for the user to set by hand, at `severity`: the parts in `targets`.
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

/// The target of one optional field.
const fn field(field: OptionalField) -> NoteTarget {
    NoteTarget::Field { field }
}

/// Errors worth falling back from: the server answered but would not or could not serve this
/// resource. Network, TLS and authentication errors stop detection instead.
fn recoverable(e: &AppError) -> bool {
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
async fn soft<T>(
    f: impl std::future::Future<Output = Result<T, AppError>>,
) -> Result<Result<T, AppError>, AppError> {
    match f.await {
        Err(e) if !recoverable(&e) => Err(e),
        r => Ok(r),
    }
}

async fn get_json<R: DeserializeOwned, T: Transport>(
    transport: &T,
    scope: &Scope,
    resource: &str,
    query: &[(&str, &str)],
) -> Result<R, AppError> {
    let body = transport.get(scope, resource, query).await?;
    decode(&body, resource)
}

fn parse_category(s: &str) -> Option<StateCategory> {
    match s.to_ascii_lowercase().replace([' ', '_'], "").as_str() {
        "proposed" => Some(StateCategory::Proposed),
        "inprogress" => Some(StateCategory::InProgress),
        "resolved" => Some(StateCategory::Resolved),
        "completed" => Some(StateCategory::Completed),
        "removed" => Some(StateCategory::Removed),
        _ => None,
    }
}

/// The fields each type uses, by type name, for the types the list gave them for.
type TypeFields = BTreeMap<String, BTreeSet<String>>;

/// Enabled types with colours and states (per-type states endpoint when the list has none),
/// and the fields of those the list gives fields for.
async fn load_types<T: Transport>(
    transport: &T,
    notes: &mut Notes,
) -> Result<(Vec<TypeDef>, TypeFields), AppError> {
    let list: wire::List<wire::WorkItemType> =
        get_json(transport, &Scope::Project, "wit/workitemtypes", &[]).await?;
    let mut types = Vec::new();
    let mut type_fields = TypeFields::new();
    let mut unknown = BTreeSet::new();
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
    Ok((types, type_fields))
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
        })
        .filter(|l| !l.types.is_empty())
        .collect()
}

/// Server error code of "the backlog iteration path that you specified is no longer valid"
/// (`InvalidTeamSettingsException`, HTTP 500): a team whose backlog iteration is not set, as a
/// team created through REST is until someone sets it (seen on Server 25H2).
const NO_BACKLOG_ITERATION: &str = "TF400497";

/// The target's team, or else the project's default team, then that team's backlog
/// configuration. Without a team the project-scoped route is tried (the server is expected
/// to use the default team). A team named in the settings whose backlog cannot be read falls
/// back to the project-scoped route, with a warning.
async fn load_backlog<T: Transport>(
    transport: &T,
    target: &Target,
    notes: &mut Notes,
) -> Result<Option<wire::BacklogConfiguration>, AppError> {
    let team = if !target.team.is_empty() {
        Some(target.team.clone())
    } else {
        let resource = format!("projects/{}", encode_segment(&target.project));
        match soft(get_json::<wire::Project, _>(
            transport,
            &Scope::Collection,
            &resource,
            &[],
        ))
        .await?
        {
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
    let backlog = |scope: Scope| async move {
        soft(get_json::<wire::BacklogConfiguration, _>(
            transport,
            &scope,
            "work/backlogconfiguration",
            &[],
        ))
        .await
    };
    let mut result = backlog(scope).await?;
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
            Ok(Some(cfg))
        }
        Err(e) => {
            notes.warn(
                &[NoteTarget::Levels],
                format!(
                "The backlog configuration is unavailable ({}); falling back to type categories.",
                e.message
            ),
            );
            Ok(None)
        }
    }
}

/// Portfolio backlogs by rank (highest first), then requirements, then tasks. Hidden backlogs
/// and unknown or disabled types are left out; a type is kept in its first level only.
fn backlog_levels(
    cfg: &wire::BacklogConfiguration,
    known: &BTreeSet<String>,
    notes: &mut Notes,
) -> Vec<Level> {
    let mut portfolio: Vec<&wire::BacklogLevel> = cfg.portfolio_backlogs.iter().collect();
    portfolio.sort_by_key(|b| std::cmp::Reverse(b.rank));
    let all = portfolio
        .into_iter()
        .chain(cfg.requirement_backlog.as_ref())
        .chain(cfg.task_backlog.as_ref());
    let mut used = BTreeSet::new();
    let mut hidden = Vec::new();
    let mut unknown = BTreeSet::new();
    let mut levels = Vec::new();
    for b in all {
        if b.is_hidden {
            hidden.push(b.name.clone());
            continue;
        }
        let mut types = Vec::new();
        for t in &b.work_item_types {
            if !known.contains(&t.name) {
                unknown.insert(t.name.clone());
            } else if used.insert(t.name.clone()) {
                types.push(t.name.clone());
            }
        }
        if !types.is_empty() {
            levels.push(Level {
                name: b.name.clone(),
                types,
            });
        }
    }
    if !hidden.is_empty() {
        notes.info(format!("Hidden backlogs left out: {}.", hidden.join(", ")));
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
    levels
}

/// The backlog configuration's state categories win over the type list's.
fn apply_mapped_states(
    types: &mut [TypeDef],
    mapped: &[wire::TypeMappedStates],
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

/// Levels from type categories. Categories group types; their order comes from the sampled
/// parent links, or else from the closest preset's levels. Empty when neither orders them.
async fn category_levels<T: Transport>(
    transport: &T,
    types: &[TypeDef],
    pairs: &[ParentPair],
    preset: &Profile,
    notes: &mut Notes,
) -> Result<Vec<Level>, AppError> {
    let cats = match soft(get_json::<wire::List<wire::WorkItemTypeCategory>, _>(
        transport,
        &Scope::Project,
        "wit/workitemtypecategories",
        &[],
    ))
    .await?
    {
        Ok(l) => l.value,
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
    // Each known type in its first category; categories in server order, by reference name.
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

/// Parent links (child type, parent type) from a WIQL link query and a batch read of the
/// items' types. Returns the sample, capped, and the number of links the query returned.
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

/// Parent link from the closest preset; dependency pairs from the server's relation types.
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

/// Keeps the candidate pairs with at least one link between two items whose types are on the
/// levels (of any type when there are no levels). The server has dependency-topology link
/// types for other purposes (tests, shared steps), so the data decides. When the links cannot
/// be counted, keeps the candidates a preset lists. Notes say what was kept and left out.
async fn used_dependencies<T: Transport>(
    transport: &T,
    fields: &FieldMap,
    candidates: Vec<DependencyLink>,
    levels: &[Level],
    presets: &[Profile],
    notes: &mut Notes,
) -> Result<Vec<DependencyLink>, AppError> {
    if candidates.is_empty() {
        return Ok(candidates);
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
        return Ok(kept);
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
    Ok(used.into_iter().map(|(d, _)| d).collect())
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

/// Says which link types the server refused in the counting query and were left out.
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

/// Links per candidate pair (either end) between items of the levels' types, from one WIQL
/// link query on the project.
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

/// Pairs dependency-topology link types through their opposite end and forward flag, leaving
/// out remote (cross-organization) ones. `None` when any of them cannot be paired from the
/// server's data.
fn server_dependency_pairs(rels: &[wire::RelationType]) -> Option<Vec<DependencyLink>> {
    let deps: Vec<&wire::RelationType> = rels
        .iter()
        .filter(|r| {
            let a = &r.attributes;
            a.topology.as_deref() == Some(DEPENDENCY_TOPOLOGY)
                && a.usage.as_deref().is_none_or(|u| u == WORK_ITEM_LINK_USAGE)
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

/// System fields from the closest preset. Points: the backlog's effort field, else the first
/// preset candidate the server has. Priority and the optional date fields: the first preset
/// candidate the server has. Rank: the backlog's order field if the server has it, else the
/// first preset candidate the server has. Blocked reason and external owner are custom fields
/// with no standard name, so they are left for the user.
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

/// The Yes/No blocked field: the first reference name the presets give `blocked_flag` (the
/// closest preset first) that the server lists and a type of the levels uses. When the type list
/// gave no fields (older servers), the server's field list alone decides, with a note. `None`
/// when the fields could not be listed: the warning about them says so.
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

// ---- Projects and teams of the collection ----------------------------------------------------

/// Page size for `projects` and `teams` (the server's default `$top` is 100).
const LIST_PAGE: usize = 100;
/// Most per-project requests in flight at once in `list_projects`.
const LIST_CONCURRENCY: usize = 8;
/// Most pages read from one list, so a server that ignores `$skip` cannot loop forever.
const LIST_MAX_PAGES: usize = 100;
/// Error code in the message of the 400 `ProjectDoesNotExistException` that `projects/{id}/teams`
/// answers for a missing or hidden project (Server 25H2). The status mapping keeps the message.
const PROJECT_MISSING: &str = "VS800075";

/// Every page of a `{ count, value }` list under the collection, paged with `$top` and
/// `$skip` (both work on Server 25H2, for projects and teams). The server also sends an
/// `x-ms-continuationtoken` header (the next skip) on a partial page; it is not used:
/// `Transport::get` returns the body only. Stops at a short page, or at a page that brings no
/// new `key`.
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

/// The projects of the collection (`GET {collection}/_apis/projects`, the server's default
/// state filter: well-formed projects), each with its process, sorted by name. Ids are
/// lowercase. The process comes from `projects/{id}?includeCapabilities=true`; it is left
/// empty when that cannot be read or does not say. Network, TLS and authentication errors
/// stop the listing.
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

/// (template type id lowercase, template name) of a project; empty strings when unknown.
/// Checked on Server 25H2: `capabilities.processTemplate` gives both, an inherited process its
/// own id, for a Reader too. There is no fallback: `projects/{id}/properties` is preview only
/// there (400 at the app's api-version), and its `System.Process Template` named one process
/// for every project.
async fn project_process<T: Transport>(
    transport: &T,
    id: &str,
) -> Result<(String, String), AppError> {
    let Ok(p) = soft(get_project(transport, id)).await? else {
        return Ok((String::new(), String::new()));
    };
    Ok(process_of(&p))
}

/// `GET {collection}/_apis/projects/{project}?includeCapabilities=true`.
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

/// (template type id lowercase, template name) from a project's capabilities.
fn process_of(p: &wire::Project) -> (String, String) {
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

/// One project of the collection, by name or id, with its process: a single
/// `GET projects/{project}?includeCapabilities=true` (the server takes either; checked on
/// Server 25H2 for the id). The id is lowercase; the process is empty when the server does not
/// say. A missing or hidden project is `NotFound` (404 on 25H2).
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
    let (process_template_id, process_name) = process_of(&p);
    Ok(ProjectInfo {
        id: p.id.trim().to_ascii_lowercase(),
        name: p.name,
        process_template_id,
        process_name,
    })
}

/// The teams of a project (`GET {collection}/_apis/projects/{id}/teams`), sorted by name.
/// The default team comes from `projects/{id}` (`defaultTeam`); when that cannot be read, no
/// team is marked default. A missing or hidden project is `NotFound`: Server 25H2 answers the
/// team list with 400 `ProjectDoesNotExistException` (VS800075), and `projects/{id}` with 404.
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
    // Both at once: the team list and the project (for its default team).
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

    // Synthetic process: Alpha > Beta > Gamma, Delta beside Gamma, Leaf below.
    const TYPE_FIELD: &str = "Ex.Type";
    const PARENT: &str = "Ex.Links.Up";
    const PARENT_OPP: &str = "Ex.Links.Down";

    /// Serves canned JSON by (scope, resource); missing ones are 404. WIQL and batch are
    /// answered from `links`, `deps` (`None`: the dependency query fails) and `item_types`.
    #[derive(Default)]
    struct FakeTransport {
        gets: HashMap<(String, String), Result<Value, ErrorCode>>,
        links: Vec<(u32, u32)>,
        deps: Option<Vec<(u32, u32, &'static str)>>,
        item_types: HashMap<u32, String>,
        /// Failures with a message, checked before `gets`.
        errors: HashMap<(String, String), AppError>,
        /// Link types the dependency count query is refused for (400 naming the first).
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
                        // The dependency count: link types ORed, both ends on the levels.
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

    /// A built-in preset with this test's levels, types and links. Its system fields stay;
    /// the type field and the optional fields the tests look at are the synthetic ones.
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
                    // A second dependency-topology pair that no item uses.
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
            Ok(json!({ "id": "p1", "name": "Demo", "defaultTeam": { "id": "t1", "name": "Demo Team" } })),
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
        // Per-type states endpoint used for Gamma; mapped states override and extend Beta.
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
        // Fields: system ones from the closest preset, points from the backlog's effort role,
        // no priority candidate on the server.
        assert_eq!(p.fields.item_type, TYPE_FIELD);
        assert_eq!(p.fields.points.as_deref(), Some("Ex.Effort"));
        assert_eq!(p.fields.priority, None);
        // Optional fields: preset candidates the server lists, rank from the backlog's order
        // role, custom fields never taken from presets.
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
        // Links: parent from the preset, dependencies paired by the server's data and kept
        // only when items on the levels use them.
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
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "Hidden backlogs left out: Hidden"
        ));
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "Closest preset: close (preset)"
        ));
        // Cross-check: Gamma directly under Alpha skips a level.
        assert!(has_note(
            &d,
            NoteSeverity::Warning,
            "skip a level: Gamma under Alpha (1 link)"
        ));
        // Kinds: the page groups notes by them.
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
        // Targets: the page leads from a note to these parts of the profile.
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
        // No effort role: the closest preset's points field is missing, another preset's exists.
        assert_eq!(d.profile.fields.points.as_deref(), Some("Ex.Size"));
        // No backlog order role: the preset's rank candidate, which the server lists.
        assert_eq!(d.profile.fields.backlog_rank.as_deref(), Some("Ex.Order"));
    }

    #[tokio::test]
    async fn parent_links_when_categories_are_missing() {
        // No project, backlog or categories: all 404 in the fake.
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
        // Preset levels kept where the server has the types.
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

    /// The base relation types plus a synthetic dependency pair `Ex.Far.*`, flagged remote
    /// when `remote`.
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
        // The server would refuse them in the count query.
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
        // Not flagged remote, yet refused: retried without it, the others still counted.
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

    /// `with_backlog(base())` with a typed field list (the flag `flag` when set) and a types list
    /// giving each type its fields from `type_fields`.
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

        // A type of the levels uses the field a preset names: set.
        let t = with_flag_fields(Some("Ex.Blocked"), &[("Beta", &["Ex.Blocked"])]);
        let d = detect(&t, &target(), &presets, || NOW).await.unwrap();
        assert_eq!(d.profile.fields.blocked_flag.as_deref(), Some("Ex.Blocked"));
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "Blocked flag field: Ex.Blocked."
        ));
        // Custom text fields by display name (the synthetic type field is one); stock, non-text
        // and untyped fields left out.
        assert_eq!(
            d.custom_text_fields,
            names(&["Ex.Type", "Ex.Notes", "Ex.Blocked", "Ex.Reason"])
        );

        // Listed, but used only by a type outside the levels: unset, with a note.
        let t = with_flag_fields(Some("Ex.Blocked"), &[("Loose", &["Ex.Blocked"])]);
        let d = detect(&t, &target(), &presets, || NOW).await.unwrap();
        assert_eq!(d.profile.fields.blocked_flag, None);
        let (kind, message) = flag_note(&d).unwrap();
        assert_eq!(kind, NoteKind::NotDetected);
        assert!(
            message.contains("no type of the levels uses it"),
            "{message}"
        );

        // The types list gives no fields: the field list alone decides, and says so.
        let t = with_flag_fields(Some("Ex.Blocked"), &[]);
        let d = detect(&t, &target(), &presets, || NOW).await.unwrap();
        assert_eq!(d.profile.fields.blocked_flag.as_deref(), Some("Ex.Blocked"));
        assert!(has_note(
            &d,
            NoteSeverity::Info,
            "did not say which types use it"
        ));

        // Not on the server: unset, with a note for the details only.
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
