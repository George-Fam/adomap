//! Which process profile each project uses, and how a profile save, a learnt process and a
//! profile delete change that. Pure: the hosts (the desktop service, the web extension through
//! the wasm bridge) load and store the settings and the profiles, and handle their conflicts.
//!
//! `exists` tells which profile ids name a saved profile, as in `resolve_profile`. A host may
//! count an id it cannot check as saved (the extension after re-reading a document others may
//! have changed), so a default that names it is not overwritten.
use super::error::{AppError, ErrorCode};
use super::profile::Profile;
use super::settings::{resolve_profile, ProjectEntry, Settings};

/// Why a profile is not deleted (`check_delete`).
pub const IN_USE: &str = "This profile is in use or is a default profile: it cannot be deleted.";

/// Decides what saving `profile` for `project` changes before anything is written, and returns
/// whether the profile is pinned on the project. A new profile (no id yet) takes the project's
/// process template id when it names none. A new profile (e.g. a fork of a shared one), or one
/// saved for a project that resolved to none, is pinned; an edited profile the project already
/// follows (e.g. a shared default) is not.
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

/// After `profile_id` was saved for the process `template` (empty while unknown): it becomes
/// the default of that process if the process has none, so the next project on it reuses the
/// profile, and the collection default if the collection has none. Whether anything changed.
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

/// A profile made while its project's process was unknown has no process template id, so it
/// never became that process's default. Once a project's process is known, its profile takes
/// that process and becomes the process's default if the process has none. Its profile is the
/// one pinned on it, or, for a project of `migrated` (migrated from 0.3, its process just
/// learnt) on no pin while its process has no default, the collection default (the 0.3
/// profile). Any other project on no pin adopts nothing: the collection default may have been
/// made for another process. Changes `settings`; returns the profiles of `profiles` that took a
/// process, to save after the settings.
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
    for profile in &adopted {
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

    /// A case of `testdata/profile-rules.json`.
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
                    profile_id: p.profile_id.clone(),
                    process_template_id: p.process_template_id.clone(),
                    overlay: ProjectOverlay::default(),
                })
                .collect(),
            process_defaults: case.defaults.process_defaults.clone(),
            default_profile_id: case.defaults.default_profile_id.clone(),
            ..Settings::default()
        }
    }

    /// A built-in preset with the id and process of `p`: the rules read nothing else.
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
}
