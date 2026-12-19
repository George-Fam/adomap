import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { ProjectEntry } from '../api/generated/ProjectEntry';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { TeamInfo } from '../api/generated/TeamInfo';
import type { Settings } from '../api/generated/Settings';
import { resolveProfile } from './profileRules';
import { isProvisional, projectEntry } from './settings';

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
 * failed lookup), matched to its tracked entry, then the tracked projects the list does not name,
 * in the order of the settings. Every server project is matched by GUID first; only an entry whose
 * GUID is still unknown (provisional id) is matched by name (any case), as `withLearntProject`
 * does. So a renamed project keeps its entry even if a new project takes its old name.
 */
export function projectRows(settings: Settings, server: ProjectInfo[] | null): ProjectRow[] {
  const used = new Set<ProjectEntry>();
  const list = server ?? [];
  const byId = list.map((info) => {
    const guid = info.id.toLowerCase();
    const entry = settings.projects.find((p) => p.id === guid) ?? null;
    if (entry) used.add(entry);
    return entry;
  });
  const rows: ProjectRow[] = list.map((info, i) => {
    const guid = info.id.toLowerCase();
    let entry = byId[i] ?? null;
    if (!entry) {
      entry = settings.projects.find((p) => !used.has(p) && isProvisional(p.id) && sameName(p.name, info.name)) ?? null;
      if (entry) used.add(entry);
    }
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
      guid: isProvisional(entry.id) ? '' : entry.id,
      processName: '',
      processTemplateId: entry.process_template_id,
      entry,
      listed: false,
    });
  }
  return rows;
}

/** What the page picked for a row: tracked or not, and its team ('' for the whole project). */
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
  return planTracking(settings, rows, picks).next;
}

/** `withTrackedProjects`, and what became of each kept entry. */
export interface TrackingPlan {
  next: Settings;
  /** Old id to new id of every entry `next` keeps (a provisional one may have taken its GUID). */
  keptIds: ReadonlyMap<string, string>;
}

/** The settings with the projects picked (see `withTrackedProjects`), and the ids of the kept entries. */
export function planTracking(
  settings: Settings,
  rows: ProjectRow[],
  picks: ReadonlyMap<string, ProjectPick>,
): TrackingPlan {
  const keptIds = new Map<string, string>();
  const pick = (r: ProjectRow): ProjectPick =>
    picks.get(r.id) ?? { tracked: r.entry !== null, team: r.entry?.team ?? '' };
  /**
   * An entry matched by GUID takes the server's current name (a renamed project: its URLs are
   * built from the name), and its process if it has none. An entry whose GUID is unknown takes the server's, unless another entry
   * has it, and its process.
   */
  const learnt = (entry: ProjectEntry, row: ProjectRow): ProjectEntry => {
    if (!row.listed) return entry;
    if (!isProvisional(entry.id)) {
      if (entry.id !== row.guid) return entry;
      const process = entry.process_template_id || row.processTemplateId;
      if (entry.name === row.name && process === entry.process_template_id) return entry;
      return { ...entry, name: row.name, process_template_id: process };
    }
    const takeGuid = row.guid !== '' && !settings.projects.some((p) => p.id === row.guid);
    return {
      ...entry,
      id: takeGuid ? row.guid : entry.id,
      process_template_id: entry.process_template_id || row.processTemplateId,
    };
  };
  const kept: ProjectEntry[] = [];
  let activeId = settings.active_project;
  for (const entry of settings.projects) {
    const row = rows.find((r) => r.entry === entry);
    if (!row) {
      kept.push(entry);
      keptIds.set(entry.id, entry.id);
      continue;
    }
    const p = pick(row);
    if (!p.tracked) continue;
    const next = learnt(p.team === entry.team ? entry : { ...entry, team: p.team }, row);
    // The active entry may have taken its GUID: `active_project` follows.
    if (entry.id === settings.active_project) activeId = next.id;
    kept.push(next);
    keptIds.set(entry.id, next.id);
  }
  const added = rows
    .filter((r) => r.entry === null && pick(r).tracked)
    .map((r) => projectEntry(r.guid, r.name, { team: pick(r).team, process_template_id: r.processTemplateId }));
  const projects = [...kept, ...added];
  const active = projects.some((p) => p.id === activeId) ? activeId : (projects[0]?.id ?? null);
  return { next: { ...settings, projects, active_project: active }, keptIds };
}

/** The tracked projects a plan drops: every entry it does not keep (as itself or under its learnt GUID). */
export function untrackedProjects(settings: Settings, plan: TrackingPlan): ProjectEntry[] {
  return settings.projects.filter((p) => !plan.keptIds.has(p.id));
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

/**
 * The scope choices of a project, as `[team, label]`: the whole project (`''`) first, then its
 * teams by name, the default team marked, each stored by its name. A saved team the list does not
 * name (renamed, or the list is not loaded) stays as a choice.
 */
export function teamOptions(teams: readonly TeamInfo[], saved: string): Array<[string, string]> {
  const opts: Array<[string, string]> = [['', 'Whole project']];
  for (const t of [...teams].sort((a, b) => a.name.localeCompare(b.name)))
    opts.push([t.name, t.is_default ? `${t.name} (default)` : t.name]);
  if (saved && !opts.some(([v]) => v === saved)) opts.push([saved, saved]);
  return opts;
}
