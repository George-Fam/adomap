import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { ProjectEntry } from '../api/generated/ProjectEntry';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { Settings } from '../api/generated/Settings';
import { resolveProfile } from './profileRules';
import { projectEntry } from './settings';

/*
 * The Projects page: which projects of the collection are tracked, with which team, and which
 * process profile each one uses.
 */

/** One row of the Projects page: a project of the server list, a tracked one, or both. */
export interface ProjectRow {
  /** The tracked entry's id, else the server's GUID. */
  id: string;
  name: string;
  /** The server's GUID, for the team list. Empty when the server list does not name it. */
  guid: string;
  /** Process name from the server list. Empty when unknown. */
  processName: string;
  processTemplateId: string;
  /** The tracked entry, or null for a project not tracked yet. */
  entry: ProjectEntry | null;
  /** Whether the server list names it. */
  listed: boolean;
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/**
 * The rows of the Projects page: every project of the server list (null while unknown or after a
 * failed lookup), matched to its tracked entry by id or name (any case), then the tracked
 * projects the list does not name, in the order of the settings.
 */
export function projectRows(settings: Settings, server: ProjectInfo[] | null): ProjectRow[] {
  const used = new Set<ProjectEntry>();
  const rows: ProjectRow[] = (server ?? []).map((info) => {
    const guid = info.id.toLowerCase();
    const entry =
      settings.projects.find((p) => !used.has(p) && p.id === guid) ??
      settings.projects.find((p) => !used.has(p) && sameName(p.name, info.name)) ??
      null;
    if (entry) used.add(entry);
    return {
      id: entry?.id ?? guid,
      name: info.name,
      guid,
      processName: info.process_name,
      processTemplateId: entry?.process_template_id || info.process_template_id.toLowerCase(),
      entry,
      listed: true,
    };
  });
  for (const entry of settings.projects) {
    if (used.has(entry)) continue;
    rows.push({
      id: entry.id,
      name: entry.name,
      guid: entry.id.startsWith('local-') ? '' : entry.id,
      processName: '',
      processTemplateId: entry.process_template_id,
      entry,
      listed: false,
    });
  }
  return rows;
}

/** What the page picked for a row: tracked or not, and its team ('' for the default team). */
export interface ProjectPick {
  tracked: boolean;
  team: string;
}

/**
 * The settings with the projects picked on the Projects page. A kept project keeps its entry
 * (pin, overlay) with the picked team; a new one is added after them with the server's GUID and
 * process; an untracked one is dropped (the host deletes its cache). The active project stays
 * if it is still tracked, else the first tracked project becomes active.
 */
export function withTrackedProjects(
  settings: Settings,
  rows: ProjectRow[],
  picks: ReadonlyMap<string, ProjectPick>,
): Settings {
  const pick = (r: ProjectRow): ProjectPick =>
    picks.get(r.id) ?? { tracked: r.entry !== null, team: r.entry?.team ?? '' };
  const kept: ProjectEntry[] = [];
  for (const entry of settings.projects) {
    const row = rows.find((r) => r.entry === entry);
    if (!row) {
      kept.push(entry);
      continue;
    }
    const p = pick(row);
    if (p.tracked) kept.push(p.team === entry.team ? entry : { ...entry, team: p.team });
  }
  const added = rows
    .filter((r) => r.entry === null && pick(r).tracked)
    .map((r) => projectEntry(r.guid, r.name, { team: pick(r).team, process_template_id: r.processTemplateId }));
  const projects = [...kept, ...added];
  const active = projects.some((p) => p.id === settings.active_project)
    ? settings.active_project
    : (projects[0]?.id ?? null);
  return { ...settings, projects, active_project: active };
}

/** The tracked projects `next` drops. */
export function untrackedProjects(settings: Settings, next: Settings): ProjectEntry[] {
  return settings.projects.filter((p) => !next.projects.some((n) => n.id === p.id));
}

/** Which profile a project uses, and how many other tracked projects use it too. */
export interface ProfileUse {
  name: string;
  /** Pinned on the project, found by its process, or the collection default. */
  source: 'pinned' | 'process_default' | 'collection_default';
  /** Other projects of `settings` that use it. */
  others: number;
}

/**
 * The profile `project` uses under `settings` (the settings as the page would save them), by the
 * rule of the host (`resolveProfile`), over the saved profiles of `snapshot`. Null when it would
 * use none.
 */
export function profileUse(
  snapshot: AppSnapshot | null | undefined,
  settings: Settings,
  project: Pick<ProjectEntry, 'id' | 'profile_id' | 'process_template_id'>,
): ProfileUse | null {
  const profiles = snapshot?.profiles ?? [];
  const exists = (id: string): boolean => profiles.some((p) => p.id === id);
  const r = resolveProfile(settings, project, exists);
  if (!r) return null;
  const others = settings.projects.filter(
    (p) => p.id !== project.id && resolveProfile(settings, p, exists)?.profileId === r.profileId,
  ).length;
  const name = profiles.find((p) => p.id === r.profileId)?.name ?? r.profileId;
  return { name, source: r.source, others };
}

/** "Shared with 2 other projects", "Own profile": what the page says of a `ProfileUse`. */
export function profileUseText(use: ProfileUse | null): string {
  if (!use) return 'No profile yet';
  const how = use.others === 0 ? 'own' : `shared with ${use.others} other project${use.others === 1 ? '' : 's'}`;
  const via = use.source === 'collection_default' ? ', collection default' : use.source === 'pinned' ? ', pinned' : '';
  return `${use.name} (${how}${via})`;
}

/** The names of the tracked projects among `ids`, in the order of the settings. */
export function projectNames(settings: Settings | null | undefined, ids: readonly string[]): string[] {
  return (settings?.projects ?? []).filter((p) => ids.includes(p.id)).map((p) => p.name);
}
