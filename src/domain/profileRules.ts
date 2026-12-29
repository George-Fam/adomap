import { appError } from '../api/client';
import type { ProfileSource } from '../api/generated/ProfileSource';

// Must stay in sync with crates/adomap-core/src/domain/profile_rules.rs (shared testdata/profile-rules.json).

export interface ProfileDefaults {
  default_profile_id: string | null;
  process_defaults: Record<string, string>;
}

export interface RuleProject {
  id: string;
  profile_id: string | null;
  process_template_id: string;
}

export interface RuleProfile {
  id: string;
  process_template_id: string;
}

export interface ResolvedProfile {
  profileId: string;
  source: ProfileSource;
}

type Exists = (id: string) => boolean;

export const IN_USE = 'This profile is in use or is a default profile: it cannot be deleted.';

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

export function fillDefaults(
  d: ProfileDefaults,
  profileId: string,
  template: string,
  exists: Exists,
): ProfileDefaults | null {
  const named = (id: string | null | undefined) => id != null && exists(id);
  const next = { default_profile_id: d.default_profile_id, process_defaults: { ...d.process_defaults } };
  let changed = false;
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
  // Unpinned projects of this process use the collection default and would lose it.
  const otherDefault = (id: string) => d.default_profile_id !== null && d.default_profile_id !== id;
  for (const p of adopted) {
    if (otherDefault(p.id) && exists(d.default_profile_id as string)) continue;
    if (!named(processDefaults[p.process_template_id])) processDefaults[p.process_template_id] = p.id;
  }
  return { processDefaults, adopted };
}

export function isInUse(d: ProfileDefaults, projects: RuleProject[], id: string, exists: Exists): boolean {
  if (d.default_profile_id === id || Object.values(d.process_defaults).includes(id)) return true;
  return projects.some((p) => p.profile_id === id || resolveProfile(d, p, exists)?.profileId === id);
}

export function checkDelete(d: ProfileDefaults, projects: RuleProject[], id: string, exists: Exists): void {
  if (isInUse(d, projects, id, exists)) throw appError('invalid_input', IN_USE);
}
