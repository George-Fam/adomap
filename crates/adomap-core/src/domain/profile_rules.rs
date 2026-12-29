//! `exists` may treat an unverified id as saved (e.g. after re-reading shared extension data
//! others may have changed), so a default naming it is not overwritten.
use std::collections::BTreeSet;

use super::error::{AppError, ErrorCode};
use super::profile::{FieldMap, Profile};
use super::settings::{resolve_profile, ProjectEntry, Settings};

pub const IN_USE: &str = "This profile is in use or is a default profile: it cannot be deleted.";

/// Pins a new profile or one saved for a project with no resolved profile; an edited profile
/// the project already follows stays unpinned.
pub fn prepare_save(
    settings: &Settings,
    project: &ProjectEntry,
    profile: &mut Profile,
    exists: impl Fn(&str) -> bool,
) -> bool {
    let is_new = profile.id.is_empty();
    if is_new && profile.process_template_id.is_empty() {
        profile.process_template_id = project.process_template_id.clone();
    }
    is_new || resolve_profile(settings, project, exists).is_none()
}

pub fn fill_defaults(
    settings: &mut Settings,
    profile_id: &str,
    template: &str,
    exists: impl Fn(&str) -> bool,
) -> bool {
    let mut changed = false;
    // Process template ids are compared trimmed and in lower case, as projects store them.
    let template = template.trim().to_lowercase();
    if !template.is_empty()
        && !settings
            .process_defaults
            .get(&template)
            .is_some_and(|id| exists(id))
    {
        settings
            .process_defaults
            .insert(template, profile_id.to_string());
        changed = true;
    }
    if !settings.default_profile_id.as_deref().is_some_and(&exists) {
        settings.default_profile_id = Some(profile_id.to_string());
        changed = true;
    }
    changed
}

/// Adopts a profile's process template once known; only migrated 0.3 projects without a pin
/// adopt the collection default, because other projects may use a different process.
/// An adopted profile does not become the process default while another profile is the collection
/// default: the unpinned projects of that process use that one and would lose it.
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
    let other_default = |id: &str| {
        let default = settings.default_profile_id.as_deref();
        default.is_some_and(|d| d != id && exists(d))
    };
    for profile in adopted.iter().filter(|p| !other_default(&p.id)) {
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
    let is_default = settings.default_profile_id.as_deref() == Some(id)
        || settings.process_defaults.values().any(|d| d == id);
    if in_use || is_default {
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
        "Profile updated: {} set from the server.",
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
        profile: Option<RuleProfile>,
        profile_id: Option<String>,
        template: Option<String>,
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
            "prepare_save" => {
                let mut p = profile(case.profile.as_ref().unwrap());
                let pin = prepare_save(&s, &s.projects[0], &mut p, exists);
                json!({ "pin": pin, "process_template_id": p.process_template_id })
            }
            "fill_defaults" => {
                let id = case.profile_id.as_deref().unwrap();
                if fill_defaults(&mut s, id, case.template.as_deref().unwrap(), exists) {
                    json!({
                        "default_profile_id": s.default_profile_id,
                        "process_defaults": s.process_defaults,
                    })
                } else {
                    Value::Null
                }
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
            "Profile updated: Activated date set from the server."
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
