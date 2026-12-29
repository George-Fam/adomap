//! `exists` may treat an unverified id as saved (e.g. after re-reading shared extension data
//! others may have changed), so a default naming it is not overwritten.
use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::error::{AppError, ErrorCode};
use super::profile::{FieldMap, Profile};
use super::settings::{resolve_profile, ProfileSource, ProjectEntry, Settings};

pub const IN_USE: &str = "This profile is in use or is a default profile: it cannot be deleted.";
pub const NOT_SHARED: &str =
    "No other project shares this profile. Save it for this project or for the process.";

/// What the person saves a profile for. `Shared` is a group of projects that share one on purpose.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum SaveScope {
    Project,
    Process,
    Shared,
}

/// What the profile in use is to a project. `Fallback`: the collection default, because the
/// project's process has no profile yet.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "snake_case")]
pub enum ProfileRole {
    Own,
    Process,
    Shared,
    Fallback,
}

/// While a project's process is not known, the collection default stands in for its profile.
pub fn process_profile<'a>(settings: &'a Settings, project: &ProjectEntry) -> Option<&'a String> {
    match project.process_template_id.as_str() {
        "" => settings.default_profile_id.as_ref(),
        template => settings.process_defaults.get(template),
    }
}

fn is_default(settings: &Settings, id: &str) -> bool {
    settings.default_profile_id.as_deref() == Some(id)
        || settings.process_defaults.values().any(|d| d == id)
}

/// Whether a default names the profile, or another project is pinned to it.
fn used_elsewhere(settings: &Settings, project: &ProjectEntry, id: &str) -> bool {
    let mut others = settings.projects.iter().filter(|p| p.id != project.id);
    is_default(settings, id) || others.any(|p| p.profile_id.as_deref() == Some(id))
}

pub fn profile_role(
    settings: &Settings,
    project: &ProjectEntry,
    exists: impl Fn(&str) -> bool,
) -> Option<ProfileRole> {
    let used = resolve_profile(settings, project, exists)?;
    let id = &used.profile_id;
    Some(if process_profile(settings, project) == Some(id) {
        ProfileRole::Process
    } else if used.source == ProfileSource::CollectionDefault {
        ProfileRole::Fallback
    } else if used_elsewhere(settings, project, id) {
        ProfileRole::Shared
    } else {
        ProfileRole::Own
    })
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SavePlan {
    /// The profile to replace. `None`: save under a new id.
    pub target: Option<String>,
    /// The saved profile becomes the one of the project's process.
    pub point: bool,
    pub pin: bool,
}

/// Only a save for the process sets a default, so a save for one project moves no other project.
pub fn plan_save(
    settings: &Settings,
    project: &ProjectEntry,
    scope: SaveScope,
    exists: impl Fn(&str) -> bool,
) -> Result<SavePlan, AppError> {
    let role = profile_role(settings, project, &exists);
    let used = resolve_profile(settings, project, &exists).map(|r| r.profile_id);
    let process = process_profile(settings, project).filter(|id| exists(id));
    let in_place = |id: Option<String>| SavePlan {
        target: id,
        ..SavePlan::default()
    };
    Ok(match scope {
        SaveScope::Project if role == Some(ProfileRole::Own) => in_place(used),
        SaveScope::Project => SavePlan {
            // Its former own profile, unless something else uses that by now.
            target: project
                .previous_profile_id
                .clone()
                .filter(|id| exists(id) && !used_elsewhere(settings, project, id)),
            pin: true,
            ..SavePlan::default()
        },
        SaveScope::Process if process.is_some() => in_place(process.cloned()),
        SaveScope::Process => SavePlan {
            target: None,
            point: true,
            // `adopt_profiles` gives a pinned profile its process once that is known.
            pin: project.process_template_id.is_empty(),
        },
        SaveScope::Shared if role == Some(ProfileRole::Shared) => in_place(used),
        SaveScope::Shared => return Err(AppError::new(ErrorCode::InvalidInput, NOT_SHARED)),
    })
}

pub fn apply_save(settings: &mut Settings, project: &ProjectEntry, plan: &SavePlan, id: &str) {
    if plan.point {
        match project.process_template_id.as_str() {
            "" => settings.default_profile_id = Some(id.to_string()),
            template => {
                let defaults = &mut settings.process_defaults;
                defaults.insert(template.to_string(), id.to_string());
            }
        }
    }
    if plan.pin {
        for p in settings.projects.iter_mut().filter(|p| p.id == project.id) {
            p.profile_id = Some(id.to_string());
            p.previous_profile_id = None;
            p.ask_profile = false;
        }
    }
}

/// The former own profile that a project remembers after its pin changed to `next`.
pub fn previous_pin(
    settings: &Settings,
    project: &ProjectEntry,
    next: Option<&str>,
    exists: impl Fn(&str) -> bool,
) -> Option<String> {
    match profile_role(settings, project, exists) {
        _ if next.is_some() => None,
        Some(ProfileRole::Own | ProfileRole::Shared) => project.profile_id.clone(),
        _ => project.previous_profile_id.clone(),
    }
}

/// The projects that a save for the process changes, by id.
pub fn process_reach(
    settings: &Settings,
    project: &ProjectEntry,
    exists: impl Fn(&str) -> bool,
) -> Vec<String> {
    let Ok(plan) = plan_save(settings, project, SaveScope::Process, &exists) else {
        return Vec::new();
    };
    let id = plan.target.clone().unwrap_or_default();
    let mut after = settings.clone();
    apply_save(&mut after, project, &plan, &id);
    let uses = |p: &&ProjectEntry| {
        resolve_profile(&after, p, |x| x == id || exists(x)).is_some_and(|r| r.profile_id == id)
    };
    let reached = after.projects.iter().filter(uses);
    reached.map(|p| p.id.clone()).collect()
}

/// The projects of the same process that a save for the process does not change, by id. A project
/// whose process is not known is not among them.
pub fn process_exceptions(
    settings: &Settings,
    project: &ProjectEntry,
    exists: impl Fn(&str) -> bool,
) -> Vec<String> {
    let template = &project.process_template_id;
    if template.is_empty() {
        return Vec::new();
    }
    let reached = process_reach(settings, project, exists);
    let on_process = |p: &&ProjectEntry| &p.process_template_id == template;
    let projects = settings.projects.iter().filter(on_process);
    let ids = projects.map(|p| p.id.clone());
    ids.filter(|id| !reached.contains(id)).collect()
}

/// Whether a person is asked about a project that is new: it gets the profile of its process, and
/// there is another one to copy.
pub fn asks_profile(
    settings: &Settings,
    project: &ProjectEntry,
    exists: impl Fn(&str) -> bool,
) -> bool {
    profile_role(settings, project, &exists) == Some(ProfileRole::Process)
        && !process_exceptions(settings, project, exists).is_empty()
}

/// Adopts a profile's process template once known; only migrated 0.3 projects without a pin
/// adopt the collection default, because other projects may use a different process.
/// Only the collection default also becomes the process default: another pinned profile belongs to
/// its project, and the unpinned projects of that process would move to it.
pub fn adopt_profiles(
    settings: &mut Settings,
    profiles: &[Profile],
    migrated: &[String],
    exists: impl Fn(&str) -> bool,
) -> Vec<Profile> {
    let mut adopted: Vec<Profile> = Vec::new();
    for project in &settings.projects {
        let template = &project.process_template_id;
        if template.is_empty() {
            continue;
        }
        let has_default = settings
            .process_defaults
            .get(template)
            .is_some_and(|id| exists(id))
            || adopted.iter().any(|a| &a.process_template_id == template);
        let id = match &project.profile_id {
            Some(id) => Some(id),
            None if !has_default && migrated.contains(&project.id) => {
                settings.default_profile_id.as_ref()
            }
            None => None,
        };
        let Some(mut profile) = id
            .filter(|id| !adopted.iter().any(|a| &a.id == *id))
            .and_then(|id| profiles.iter().find(|p| &p.id == id))
            .filter(|p| p.process_template_id.is_empty())
            .cloned()
        else {
            continue;
        };
        profile.process_template_id = template.clone();
        adopted.push(profile);
    }
    let default = settings.default_profile_id.clone();
    for profile in adopted.iter().filter(|p| Some(&p.id) == default.as_ref()) {
        let template = &profile.process_template_id;
        if !settings
            .process_defaults
            .get(template)
            .is_some_and(|id| exists(id))
        {
            settings
                .process_defaults
                .insert(template.clone(), profile.id.clone());
        }
    }
    adopted
}

/// Refuses to delete a profile someone uses: a project is pinned on it or resolves to it, or it
/// is a process's default or the collection default.
pub fn check_delete(
    settings: &Settings,
    id: &str,
    exists: impl Fn(&str) -> bool,
) -> Result<(), AppError> {
    let in_use = settings.projects.iter().any(|p| {
        p.profile_id.as_deref() == Some(id)
            || resolve_profile(settings, p, &exists).is_some_and(|r| r.profile_id == id)
    });
    if in_use || is_default(settings, id) {
        return Err(AppError::new(ErrorCode::InvalidInput, IN_USE));
    }
    Ok(())
}

pub struct NewField {
    pub key: &'static str,
    pub label: &'static str,
    pub field: fn(&mut FieldMap) -> &mut Option<String>,
}

/// The new optional fields. Add one here when it is added to `FieldMap` and the presets name it,
/// so saved profiles take it as they took `activated_date` (0.5).
pub const NEW_FIELDS: &[NewField] = &[NewField {
    key: "activated_date",
    label: "Activated date",
    field: |f| &mut f.activated_date,
}];

fn unset_new_fields(
    profile: &Profile,
    presets: &[Profile],
) -> Vec<(&'static NewField, Vec<String>)> {
    let get = |n: &NewField, f: &FieldMap| (n.field)(&mut f.clone()).clone();
    NEW_FIELDS
        .iter()
        .filter(|n| get(n, &profile.fields).is_none())
        .filter(|n| !profile.declined_fields.iter().any(|k| k == n.key))
        .map(|n| {
            let mut names: Vec<String> = Vec::new();
            for r in presets.iter().filter_map(|p| get(n, &p.fields)) {
                if !names.contains(&r) {
                    names.push(r);
                }
            }
            (n, names)
        })
        .filter(|(_, names)| !names.is_empty())
        .collect()
}

/// If false, the host skips fetching the server's field list.
pub fn needs_new_fields(profile: &Profile, presets: &[Profile]) -> bool {
    !unset_new_fields(profile, presets).is_empty()
}

pub fn fill_new_fields(
    profile: &mut Profile,
    presets: &[Profile],
    server: &BTreeSet<String>,
) -> Vec<&'static str> {
    let mut filled = Vec::new();
    for (n, names) in unset_new_fields(profile, presets) {
        if let Some(r) = names.into_iter().find(|r| server.contains(r)) {
            *(n.field)(&mut profile.fields) = Some(r);
            filled.push(n.label);
        }
    }
    filled
}

pub fn tidy_declined(profile: &mut Profile) {
    // The `FieldMap` keys as serialized, so no field name is listed here.
    let fields = serde_json::to_value(&profile.fields).unwrap_or_default();
    let mut kept: Vec<String> = Vec::new();
    for key in std::mem::take(&mut profile.declined_fields) {
        let set = fields.get(&key).is_some_and(|v| v.is_string());
        if !set && !kept.contains(&key) {
            kept.push(key);
        }
    }
    profile.declined_fields = kept;
}

pub fn filled_notice(labels: &[&str]) -> String {
    format!(
        "Found on the server and used now: {}. Open Profile and save to keep this in the profile.",
        labels.join(", ")
    )
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use serde::Deserialize;
    use serde_json::{json, Value};

    use super::*;
    use crate::domain::settings::ProjectOverlay;

    #[derive(Deserialize)]
    struct Defaults {
        default_profile_id: Option<String>,
        process_defaults: BTreeMap<String, String>,
    }

    #[derive(Deserialize)]
    struct RuleProject {
        id: String,
        profile_id: Option<String>,
        process_template_id: String,
        #[serde(default)]
        previous_profile_id: Option<String>,
    }

    #[derive(Deserialize)]
    struct RuleProfile {
        id: String,
        process_template_id: String,
    }

    #[derive(Deserialize)]
    struct Case {
        name: String,
        rule: String,
        defaults: Defaults,
        #[serde(default)]
        projects: Vec<RuleProject>,
        saved: Vec<String>,
        #[serde(default)]
        any: bool,
        scope: Option<SaveScope>,
        profile_id: Option<String>,
        #[serde(default)]
        profiles: Vec<RuleProfile>,
        #[serde(default)]
        migrated: Vec<String>,
        expected: Value,
    }

    fn settings(case: &Case) -> Settings {
        Settings {
            projects: case
                .projects
                .iter()
                .map(|p| ProjectEntry {
                    id: p.id.clone(),
                    name: p.id.clone(),
                    team: String::new(),
                    lane_teams: Vec::new(),
                    profile_id: p.profile_id.clone(),
                    process_template_id: p.process_template_id.clone(),
                    overlay: ProjectOverlay::default(),
                    team_units: Default::default(),
                    previous_profile_id: p.previous_profile_id.clone(),
                    ask_profile: false,
                    shown_types: vec![],
                })
                .collect(),
            process_defaults: case.defaults.process_defaults.clone(),
            default_profile_id: case.defaults.default_profile_id.clone(),
            ..Settings::default()
        }
    }

    fn profile(p: &RuleProfile) -> Profile {
        Profile {
            id: p.id.clone(),
            process_template_id: p.process_template_id.clone(),
            ..crate::presets::builtin()[0].clone()
        }
    }

    fn run(case: &Case) -> Value {
        let mut s = settings(case);
        let exists = |id: &str| case.any || case.saved.iter().any(|x| x == id);
        match case.rule.as_str() {
            "resolve" => s
                .projects
                .iter()
                .map(|p| match resolve_profile(&s, p, exists) {
                    Some(r) => json!({ "profile_id": r.profile_id, "source": r.source }),
                    None => Value::Null,
                })
                .collect(),
            "save" => {
                let (project, scope) = (s.projects[0].clone(), case.scope.unwrap());
                let role = profile_role(&s, &project, exists);
                let used = |s: &Settings| -> Vec<Option<String>> {
                    let id = |p| resolve_profile(s, p, |x| x == "new" || exists(x));
                    let ids = s.projects.iter().map(|p| id(p).map(|r| r.profile_id));
                    ids.collect()
                };
                let before = used(&s);
                let plan = match plan_save(&s, &project, scope, exists) {
                    Ok(plan) => plan,
                    Err(e) => return json!({ "role": role, "refused": e.message }),
                };
                let reach = process_reach(&s, &project, exists);
                let id = plan.target.clone().unwrap_or("new".into());
                apply_save(&mut s, &project, &plan, &id);
                let after = used(&s);
                if scope == SaveScope::Process {
                    let all = s.projects.iter().zip(&after);
                    let changed = all.filter(|(_, x)| x.as_ref() == Some(&id));
                    let changed: Vec<_> = changed.map(|(p, _)| p.id.clone()).collect();
                    assert_eq!(reach, changed, "{}", case.name);
                }
                json!({ "role": role, "saved": id, "pin": plan.pin, "before": before, "after": after })
            }
            "exceptions" => json!(process_exceptions(&s, &s.projects[0], exists)),
            "ask" => json!(asks_profile(&s, &s.projects[0], exists)),
            "pin" => {
                let next = case.profile_id.as_deref();
                json!({ "previous": previous_pin(&s, &s.projects[0], next, exists) })
            }
            "adopt" => {
                let profiles: Vec<Profile> = case.profiles.iter().map(profile).collect();
                let adopted = adopt_profiles(&mut s, &profiles, &case.migrated, exists);
                let adopted: Vec<Value> = adopted
                    .iter()
                    .map(|p| json!({ "id": p.id, "process_template_id": p.process_template_id }))
                    .collect();
                json!({ "process_defaults": s.process_defaults, "adopted": adopted })
            }
            "delete" => {
                let id = case.profile_id.as_deref().unwrap();
                let refused = match check_delete(&s, id, exists) {
                    Ok(()) => false,
                    Err(e) => {
                        assert_eq!(
                            (e.code, e.message.as_str()),
                            (ErrorCode::InvalidInput, IN_USE)
                        );
                        true
                    }
                };
                json!({ "refused": refused })
            }
            other => panic!("unknown rule {other}"),
        }
    }

    #[test]
    fn shared_cases() {
        // Shared with the extension's rules (src/domain/profileRules.ts).
        let file: Value =
            serde_json::from_str(include_str!("../../testdata/profile-rules.json")).unwrap();
        let cases: Vec<Case> = serde_json::from_value(file["cases"].clone()).unwrap();
        assert!(!cases.is_empty());
        for case in &cases {
            assert_eq!(run(case), case.expected, "{}", case.name);
        }
    }

    fn old_profile() -> Profile {
        let mut p = crate::presets::builtin().remove(0);
        p.fields.activated_date = None;
        p
    }

    const ACTIVATED: &str = "Microsoft.VSTS.Common.ActivatedDate";

    #[test]
    fn a_new_field_is_filled_when_the_server_has_it() {
        let presets = crate::presets::builtin();
        let mut p = old_profile();
        assert!(needs_new_fields(&p, &presets));
        let server = BTreeSet::from([ACTIVATED.to_string()]);
        assert_eq!(
            fill_new_fields(&mut p, &presets, &server),
            ["Activated date"]
        );
        assert_eq!(p.fields.activated_date.as_deref(), Some(ACTIVATED));
        assert!(!needs_new_fields(&p, &presets));
        assert_eq!(
            filled_notice(&["Activated date"]),
            "Found on the server and used now: Activated date. Open Profile and save to keep this in the profile."
        );
    }

    #[test]
    fn a_new_field_stays_unset_when_the_server_lacks_it() {
        let presets = crate::presets::builtin();
        let mut p = old_profile();
        let before = p.clone();
        let server = BTreeSet::from(["System.Title".to_string()]);
        assert!(fill_new_fields(&mut p, &presets, &server).is_empty());
        assert_eq!(p, before);
    }

    #[test]
    fn a_field_the_user_set_is_never_changed() {
        let presets = crate::presets::builtin();
        let mut p = old_profile();
        p.fields.activated_date = Some("Custom.Started".into());
        assert!(!needs_new_fields(&p, &presets));
        let server = BTreeSet::from([ACTIVATED.to_string(), "Custom.Started".to_string()]);
        assert!(fill_new_fields(&mut p, &presets, &server).is_empty());
        assert_eq!(p.fields.activated_date.as_deref(), Some("Custom.Started"));
    }

    #[test]
    fn a_declined_field_is_never_filled() {
        let presets = crate::presets::builtin();
        let mut p = old_profile();
        p.declined_fields = vec!["activated_date".into()];
        assert!(!needs_new_fields(&p, &presets));
        let server = BTreeSet::from([ACTIVATED.to_string()]);
        assert!(fill_new_fields(&mut p, &presets, &server).is_empty());
        assert_eq!(p.fields.activated_date, None);
    }

    #[test]
    fn a_chosen_field_leaves_the_declined_list_and_repeats_go() {
        let mut p = old_profile();
        p.declined_fields = vec![
            "activated_date".into(),
            "no_such_field".into(),
            "closed_date".into(),
            "no_such_field".into(),
        ];
        p.fields.activated_date = Some("Custom.Started".into());
        p.fields.closed_date = None;
        tidy_declined(&mut p);
        assert_eq!(p.declined_fields, ["no_such_field", "closed_date"]);
    }

    #[test]
    fn a_profile_saved_without_the_list_loads_with_none() {
        let mut v = serde_json::to_value(old_profile()).unwrap();
        v.as_object_mut().unwrap().remove("declined_fields");
        let p: Profile = serde_json::from_value(v).unwrap();
        assert!(p.declined_fields.is_empty());
        assert!(needs_new_fields(&p, &crate::presets::builtin()));
    }
}
