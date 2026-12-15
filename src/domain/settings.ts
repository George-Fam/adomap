import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { ProfileSource } from '../api/generated/ProfileSource';
import type { ProjectEntry } from '../api/generated/ProjectEntry';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { Settings } from '../api/generated/Settings';

/** Same values as `Settings::default()` in `crates/adomap-core/src/domain/settings.rs`. */
export const DEFAULT_SETTINGS: Settings = {
  format: 2,
  connection: {
    server_url: '',
    collection: 'DefaultCollection',
    auth: 'pat',
    api_version: '7.1',
    allow_http: false,
    ca_cert_path: '',
  },
  projects: [],
  active_project: null,
  process_defaults: {},
  default_profile_id: null,
  theme: 'system',
  diagnose: false,
  legacy_keyring_account: null,
};

export const EMPTY_OVERLAY: ProjectOverlay = { wiql_filter: '', area_path: '', hidden_types: [], hidden_states: [] };

/** The project the app shows, or null. */
export function activeProject(settings: Settings | null | undefined): ProjectEntry | null {
  if (!settings?.active_project) return null;
  return settings.projects.find((p) => p.id === settings.active_project) ?? null;
}

/**
 * Settings with the active project known by `name`, as the settings dialog edits one project.
 * The same name keeps the entry. Another name replaces it with a new entry (no id: the host
 * gives it one) that keeps the overlay, so a WIQL filter survives a project change as before.
 */
export function withProjectName(settings: Settings, name: string): Settings {
  const current = activeProject(settings);
  if (current?.name === name) return settings;
  const entry: ProjectEntry = {
    id: '',
    name,
    team: '',
    profile_id: null,
    process_template_id: '',
    overlay: current?.overlay ?? EMPTY_OVERLAY,
  };
  const others = settings.projects.filter((p) => p !== current);
  // The host makes the first project active when `active_project` names none.
  return { ...settings, projects: [entry, ...others], active_project: null };
}

/** Prefix of a provisional project id (`is_provisional_id` in the core): the GUID is unknown. */
const PROVISIONAL_PREFIX = 'local-';

/** Whether the active project's GUID or process template id is still unknown. */
export function needsLearning(settings: Settings | null | undefined): boolean {
  const p = activeProject(settings);
  return !!p && (p.id.startsWith(PROVISIONAL_PREFIX) || p.process_template_id === '');
}

/**
 * Settings with the active project's GUID and process template id taken from the server's
 * project list (matched by name, any case), as `learn_active` does in the desktop service.
 * The GUID replaces a provisional id only, and only if no other entry has it. Null when nothing
 * is learnt.
 */
export function withLearntProject(settings: Settings, projects: ProjectInfo[]): Settings | null {
  const current = activeProject(settings);
  if (!current) return null;
  const info = projects.find((p) => p.name.toLowerCase() === current.name.toLowerCase());
  if (!info) return null;
  const guid = info.id.toLowerCase();
  const takeGuid =
    current.id.startsWith(PROVISIONAL_PREFIX) && guid !== '' && !settings.projects.some((p) => p.id === guid);
  const template = current.process_template_id || info.process_template_id.toLowerCase();
  if (!takeGuid && template === current.process_template_id) return null;
  const id = takeGuid ? guid : current.id;
  return {
    ...settings,
    projects: settings.projects.map((p) => (p === current ? { ...p, id, process_template_id: template } : p)),
    active_project: id,
  };
}

/** Settings with `profileId` as the collection default. */
export function withCollectionDefault(settings: Settings, profileId: string): Settings {
  return { ...settings, default_profile_id: profileId };
}

/** Settings with `profileId` as the default of the process `templateId`. */
export function withProcessDefault(settings: Settings, templateId: string, profileId: string): Settings {
  return { ...settings, process_defaults: { ...settings.process_defaults, [templateId]: profileId } };
}

/** The ids of the projects that use `profileId`, from the host's profile list. */
export function projectsUsing(snapshot: AppSnapshot | null | undefined, profileId: string): string[] {
  return snapshot?.profiles.find((p) => p.id === profileId)?.projects ?? [];
}

const otherProjects = (n: number): string => (n === 1 ? '1 other project' : `${n} other projects`);

/**
 * What the user is told about the active project's profile:
 * - `shared`: found by pin or by process; says how many other projects use it.
 * - `unknown_process`: no profile for the project's process, so the collection default is
 *   used. `templateId` is the project's process template id, empty while unknown.
 */
export type ProfileNotice =
  { kind: 'shared'; text: string } | { kind: 'unknown_process'; text: string; templateId: string; profileId: string };

/** Null without a profile, or from a host that resolves none (the web extension). */
export function profileNotice(snapshot: AppSnapshot | null | undefined): ProfileNotice | null {
  const project = activeProject(snapshot?.settings);
  const profile = snapshot?.profile;
  const source = snapshot?.profile_source;
  if (!project || !profile || !source) return null;
  if (source === 'collection_default') {
    return {
      kind: 'unknown_process',
      text: `No profile for the process of ${project.name} yet. It uses the collection default, "${profile.name}".`,
      templateId: project.process_template_id,
      profileId: profile.id,
    };
  }
  const others = projectsUsing(snapshot, profile.id).filter((id) => id !== project.id).length;
  return {
    kind: 'shared',
    text:
      others > 0
        ? `Uses profile "${profile.name}", shared with ${otherProjects(others)}.`
        : `Uses profile "${profile.name}".`,
  };
}

/** How a project's profile was found, as `resolve_profile` says it. */
export interface ResolvedProfile {
  profileId: string;
  source: ProfileSource;
}

/**
 * The profile `project` uses: pinned, else its process's default, else the collection default;
 * a candidate that does not exist is skipped. The same rule as `resolve_profile` in
 * `crates/adomap-core/src/domain/settings.rs`, for a host that resolves in the page (the web
 * extension). Keep both in step.
 */
export function resolveProfile(
  settings: Pick<Settings, 'process_defaults' | 'default_profile_id'>,
  project: Pick<ProjectEntry, 'profile_id' | 'process_template_id'>,
  exists: (id: string) => boolean,
): ResolvedProfile | null {
  const template = project.process_template_id ? settings.process_defaults[project.process_template_id] : undefined;
  const candidates: Array<[string | null | undefined, ProfileSource]> = [
    [project.profile_id, 'pinned'],
    [template, 'process_default'],
    [settings.default_profile_id, 'collection_default'],
  ];
  for (const [id, source] of candidates) if (id && exists(id)) return { profileId: id, source };
  return null;
}
