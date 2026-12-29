import { appError } from '../api/client';
import type { ProfileRole } from '../api/generated/ProfileRole';
import type { ProfileSource } from '../api/generated/ProfileSource';
import type { SaveScope } from '../api/generated/SaveScope';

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
export const NOT_SHARED = 'No other project shares this profile. Save it for this project or for the process.';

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

type Project = Pick<RuleProject, 'id' | 'profile_id' | 'process_template_id'>;

// While a project's process is not known, the collection default stands in for its profile.
export function processProfile(d: ProfileDefaults, project: Project): string | null {
  const template = project.process_template_id;
  return (template ? d.process_defaults[template] : d.default_profile_id) ?? null;
}

const isDefault = (d: ProfileDefaults, id: string): boolean =>
  d.default_profile_id === id || Object.values(d.process_defaults).includes(id);

export function profileRole(
  d: ProfileDefaults,
  projects: RuleProject[],
  project: Project,
  exists: Exists,
): ProfileRole | null {
  const used = resolveProfile(d, project, exists);
  if (!used) return null;
  const id = used.profileId;
  if (processProfile(d, project) === id) return 'process';
  if (used.source === 'collection_default') return 'fallback';
  return isDefault(d, id) || projects.some((p) => p.id !== project.id && p.profile_id === id) ? 'shared' : 'own';
}

export interface SavePlan {
  // The profile to replace; null: save under a new id.
  target: string | null;
  // The saved profile becomes the one of the project's process.
  point: boolean;
  pin: boolean;
}

// Only a save for the process sets a default, so a save for one project moves no other project.
export function planSave(
  d: ProfileDefaults,
  projects: RuleProject[],
  project: Project,
  scope: SaveScope,
  exists: Exists,
): SavePlan {
  const role = profileRole(d, projects, project, exists);
  const inPlace = (target: string | null) => ({ target, point: false, pin: false });
  if (scope === 'process') {
    const id = processProfile(d, project);
    // `adoptProfiles` gives a pinned profile its process once that is known.
    return id !== null && exists(id) ? inPlace(id) : { target: null, point: true, pin: !project.process_template_id };
  }
  if (role === (scope === 'project' ? 'own' : 'shared'))
    return inPlace(resolveProfile(d, project, exists)?.profileId ?? null);
  if (scope === 'shared') throw appError('invalid_input', NOT_SHARED);
  return { target: null, point: false, pin: true };
}

export function withProcessProfile(d: ProfileDefaults, project: Project, id: string): ProfileDefaults {
  const template = project.process_template_id;
  if (!template) return { ...d, default_profile_id: id };
  return { ...d, process_defaults: { ...d.process_defaults, [template]: id } };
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
  // Another pinned profile belongs to its project: unpinned projects of this process would move to it.
  for (const p of adopted) {
    if (p.id !== d.default_profile_id) continue;
    if (!named(processDefaults[p.process_template_id])) processDefaults[p.process_template_id] = p.id;
  }
  return { processDefaults, adopted };
}

export function isInUse(d: ProfileDefaults, projects: RuleProject[], id: string, exists: Exists): boolean {
  if (isDefault(d, id)) return true;
  return projects.some((p) => p.profile_id === id || resolveProfile(d, p, exists)?.profileId === id);
}

export function checkDelete(d: ProfileDefaults, projects: RuleProject[], id: string, exists: Exists): void {
  if (isInUse(d, projects, id, exists)) throw appError('invalid_input', IN_USE);
}
