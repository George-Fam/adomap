import { appError } from '../api/client';
import type { ProfileSource } from '../api/generated/ProfileSource';

/*
 * Which process profile each project uses, and how a profile save, a learnt process and a
 * profile delete change that: the rules of `crates/adomap-core/src/domain/profile_rules.rs`
 * (and `resolve_profile`), for a host that applies them in the page (the web extension). Same
 * names and semantics; both are tested against `crates/adomap-core/testdata/profile-rules.json`.
 *
 * `exists` tells which profile ids name a saved profile. A host may count an id it cannot check
 * as saved (the extension after re-reading a document others may have changed).
 */

/** The collection default and the default profile of each process template. */
export interface ProfileDefaults {
  default_profile_id: string | null;
  process_defaults: Record<string, string>;
}

/** What the rules read of a project. */
export interface RuleProject {
  id: string;
  profile_id: string | null;
  process_template_id: string;
}

/** What the rules read of a profile. */
export interface RuleProfile {
  id: string;
  process_template_id: string;
}

/** How a project's profile was found, as `resolve_profile` says it. */
export interface ResolvedProfile {
  profileId: string;
  source: ProfileSource;
}

type Exists = (id: string) => boolean;

/** Why a profile is not deleted (`checkDelete`), as `profile_rules::IN_USE`. */
export const IN_USE = 'This profile is in use or is a default profile: it cannot be deleted.';

/**
 * The profile `project` uses: pinned, else its process's default, else the collection default;
 * a candidate that does not exist is skipped (`resolve_profile`).
 */
export function resolveProfile(
  d: ProfileDefaults,
  project: Pick<RuleProject, 'profile_id' | 'process_template_id'>,
  exists: Exists,
): ResolvedProfile | null {
  const template = project.process_template_id ? d.process_defaults[project.process_template_id] : undefined;
  const candidates: Array<[string | null | undefined, ProfileSource]> = [
    [project.profile_id, 'pinned'],
    [template, 'process_default'],
    [d.default_profile_id, 'collection_default'],
  ];
  for (const [id, source] of candidates) if (id != null && exists(id)) return { profileId: id, source };
  return null;
}

/**
 * What saving `profile` for `project` decides before anything is written (`prepare_save`): a
 * new profile (no id yet) takes the project's process template id when it names none; it is
 * pinned on the project if it is new or the project resolved to none.
 */
export function prepareSave(
  d: ProfileDefaults,
  project: Pick<RuleProject, 'profile_id' | 'process_template_id'>,
  profile: RuleProfile,
  exists: Exists,
): { pin: boolean; processTemplateId: string } {
  const isNew = profile.id === '';
  const processTemplateId =
    isNew && !profile.process_template_id ? project.process_template_id : profile.process_template_id;
  return { pin: isNew || resolveProfile(d, project, exists) === null, processTemplateId };
}

/**
 * The defaults after `profileId` was saved for the process `template` ('' while unknown)
 * (`fill_defaults`): it becomes the process's default and the collection default where they name
 * no saved profile. Null when nothing changes.
 */
export function fillDefaults(
  d: ProfileDefaults,
  profileId: string,
  template: string,
  exists: Exists,
): ProfileDefaults | null {
  const named = (id: string | null | undefined) => id != null && exists(id);
  const next = { default_profile_id: d.default_profile_id, process_defaults: { ...d.process_defaults } };
  let changed = false;
  // Process template ids are compared trimmed and in lower case, as projects store them.
  const key = template.trim().toLowerCase();
  if (key && !named(next.process_defaults[key])) {
    next.process_defaults[key] = profileId;
    changed = true;
  }
  if (!named(next.default_profile_id)) {
    next.default_profile_id = profileId;
    changed = true;
  }
  return changed ? next : null;
}

/**
 * The profiles of `profiles` that take the process of their project, and the process defaults
 * after that (`adopt_profiles`). A project's profile is the one pinned on it, or, for a project
 * of `migrated` on no pin while its process has no default, the collection default. A profile
 * that already names a process adopts nothing.
 */
export function adoptProfiles<P extends RuleProfile>(
  d: ProfileDefaults,
  projects: RuleProject[],
  profiles: P[],
  migrated: string[],
  exists: Exists,
): { processDefaults: Record<string, string>; adopted: P[] } {
  const named = (id: string | undefined) => id !== undefined && exists(id);
  const adopted: P[] = [];
  for (const project of projects) {
    const template = project.process_template_id;
    if (!template) continue;
    const hasDefault = named(d.process_defaults[template]) || adopted.some((a) => a.process_template_id === template);
    const id = project.profile_id ?? (!hasDefault && migrated.includes(project.id) ? d.default_profile_id : null);
    if (id == null || adopted.some((a) => a.id === id)) continue;
    const profile = profiles.find((p) => p.id === id);
    if (!profile || profile.process_template_id) continue;
    adopted.push({ ...profile, process_template_id: template });
  }
  const processDefaults = { ...d.process_defaults };
  for (const p of adopted) {
    if (!named(processDefaults[p.process_template_id])) processDefaults[p.process_template_id] = p.id;
  }
  return { processDefaults, adopted };
}

/**
 * Whether someone uses the profile `id`: a project of `projects` is pinned on it or resolves to
 * it, or it is a process's default or the collection default.
 */
export function isInUse(d: ProfileDefaults, projects: RuleProject[], id: string, exists: Exists): boolean {
  if (d.default_profile_id === id || Object.values(d.process_defaults).includes(id)) return true;
  return projects.some((p) => p.profile_id === id || resolveProfile(d, p, exists)?.profileId === id);
}

/** Refuses (throws an `AppError`) to delete a profile someone uses (`check_delete`). */
export function checkDelete(d: ProfileDefaults, projects: RuleProject[], id: string, exists: Exists): void {
  if (isInUse(d, projects, id, exists)) throw appError('invalid_input', IN_USE);
}
