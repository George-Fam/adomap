import type { ProjectEntry } from '../api/generated/ProjectEntry';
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
