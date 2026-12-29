import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { ProjectEntry } from '../api/generated/ProjectEntry';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { SaveScope } from '../api/generated/SaveScope';
import type { Settings } from '../api/generated/Settings';

// Must stay in sync with Settings::default() in crates/adomap-core/src/domain/settings.rs.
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
};

export const EMPTY_OVERLAY: ProjectOverlay = { wiql_filter: '', area_path: '', hidden_types: [], hidden_states: [] };

export function projectEntry(
  id: string,
  name: string,
  over: Partial<Omit<ProjectEntry, 'id' | 'name'>> = {},
): ProjectEntry {
  return {
    id,
    name,
    team: '',
    lane_teams: [],
    profile_id: null,
    process_template_id: '',
    overlay: EMPTY_OVERLAY,
    team_units: {},
    ...over,
  };
}

export function activeProject(settings: Settings | null | undefined): ProjectEntry | null {
  if (!settings?.active_project) return null;
  return settings.projects.find((p) => p.id === settings.active_project) ?? null;
}

// The project goes by name: a refresh that learns its GUID changes the id, and the data stays the same.
function dataSource(settings: Settings | null | undefined): string {
  const c = settings?.connection;
  const project = activeProject(settings);
  return JSON.stringify([
    c?.server_url,
    c?.collection,
    c?.auth,
    c?.api_version,
    c?.allow_http,
    c?.ca_cert_path,
    c?.kerberos_spn || undefined,
    project?.name,
    project?.team,
  ]);
}

export function readsOtherData(before: Settings | null | undefined, after: Settings | null | undefined): boolean {
  return dataSource(before) !== dataSource(after);
}

export function withProjectName(settings: Settings, name: string): Settings {
  const current = activeProject(settings);
  if (current?.name === name) return settings;
  const entry = projectEntry('', name, { overlay: current?.overlay ?? EMPTY_OVERLAY });
  const others = settings.projects.filter((p) => p !== current);
  // The host makes the first project active when `active_project` names none.
  return { ...settings, projects: [entry, ...others], active_project: null };
}

// Must stay in sync with is_provisional_id in adomap-core.
const PROVISIONAL_PREFIX = 'local-';

export function isProvisional(id: string): boolean {
  return id.startsWith(PROVISIONAL_PREFIX);
}

export function needsLearning(settings: Settings | null | undefined): boolean {
  const p = activeProject(settings);
  return !!p && (isProvisional(p.id) || p.process_template_id === '');
}

export function withLearntProject(settings: Settings, projects: ProjectInfo[]): Settings | null {
  const current = activeProject(settings);
  if (!current) return null;
  const info = projects.find((p) => p.name.toLowerCase() === current.name.toLowerCase());
  if (!info) return null;
  const guid = info.id.toLowerCase();
  const takeGuid = isProvisional(current.id) && guid !== '' && !settings.projects.some((p) => p.id === guid);
  const template = current.process_template_id || info.process_template_id.toLowerCase();
  if (!takeGuid && template === current.process_template_id) return null;
  const id = takeGuid ? guid : current.id;
  return {
    ...settings,
    projects: settings.projects.map((p) => (p === current ? { ...p, id, process_template_id: template } : p)),
    active_project: id,
  };
}

export function withCollectionDefault(settings: Settings, profileId: string): Settings {
  return { ...settings, default_profile_id: profileId };
}

export function withProcessDefault(settings: Settings, templateId: string, profileId: string): Settings {
  return { ...settings, process_defaults: { ...settings.process_defaults, [templateId]: profileId } };
}

export function projectsUsing(snapshot: AppSnapshot | null | undefined, profileId: string): string[] {
  return snapshot?.profiles.find((p) => p.id === profileId)?.projects ?? [];
}

// Null: the profile reaches other projects, so the person is asked.
export function scopeWithoutAsking(snapshot: AppSnapshot | null | undefined, oneProject: boolean): SaveScope | null {
  const role = snapshot?.profile_role;
  if (oneProject || role === 'own') return 'project';
  if (!role) return 'process';
  // The others of this process keep the collection default.
  if (role === 'fallback') return 'project';
  if (projectsUsing(snapshot, snapshot.profile?.id ?? '').length > 1) return null;
  return role === 'process' ? 'process' : 'project';
}

const otherProjects = (n: number): string => (n === 1 ? '1 other project' : `${n} other projects`);

export interface DefaultProfileUse {
  projectId: string;
  profileId: string;
  name: string;
}

// Null for a project with a profile of its own: one it is pinned to, or the one saved for its process.
export function defaultProfileUse(snapshot: AppSnapshot | null | undefined): DefaultProfileUse | null {
  const project = activeProject(snapshot?.settings);
  const profile = snapshot?.profile;
  if (!project || !profile || snapshot?.profile_source !== 'collection_default') return null;
  return { projectId: project.id, profileId: profile.id, name: profile.name };
}

export type ProfileNotice =
  { kind: 'shared'; text: string } | { kind: 'unknown_process'; text: string; templateId: string; profileId: string };

export function profileNotice(snapshot: AppSnapshot | null | undefined): ProfileNotice | null {
  const project = activeProject(snapshot?.settings);
  const profile = snapshot?.profile;
  const source = snapshot?.profile_source;
  if (!project || !profile || !source) return null;
  if (source === 'collection_default') {
    return {
      kind: 'unknown_process',
      text: `${project.name} has no profile for its process yet. Using collection default "${profile.name}".`,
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

export const SERVICES_ROOT = 'https://dev.azure.com';

export function isServicesHost(serverUrl: string): boolean {
  let host: string;
  try {
    host = new URL(serverUrl.trim()).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host === 'dev.azure.com' || host.endsWith('.visualstudio.com');
}

const ORGANIZATION = /^[A-Za-z0-9][A-Za-z0-9-]*$/;

// Accepts dev.azure.com/<org> and legacy <org>.visualstudio.com (with optional /DefaultCollection); longer paths return null to stay as typed.
export function servicesOrganization(serverUrl: string): { server_url: string; collection: string } | null {
  let url: URL;
  try {
    url = new URL(serverUrl.trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return null;
  const host = url.hostname.toLowerCase();
  const segments = url.pathname.split('/').filter((s) => s !== '');
  let org: string | undefined;
  if (host === 'dev.azure.com') {
    if (segments.length === 1) org = segments[0];
  } else if (host.endsWith('.visualstudio.com')) {
    const labels = host.split('.');
    const legacyPath =
      segments.length === 0 || (segments.length === 1 && segments[0]?.toLowerCase() === 'defaultcollection');
    if (labels.length === 3 && legacyPath) org = labels[0];
  }
  if (!org || !ORGANIZATION.test(org)) return null;
  return { server_url: SERVICES_ROOT, collection: org };
}
