import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { ProjectEntry } from '../api/generated/ProjectEntry';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { TeamInfo } from '../api/generated/TeamInfo';
import type { Settings } from '../api/generated/Settings';
import { resolveProfile } from './profileRules';
import { isProvisional, projectEntry } from './settings';

export interface ProjectRow {
  id: string;
  name: string;
  guid: string;
  processName: string;
  processTemplateId: string;
  entry: ProjectEntry | null;
  listed: boolean;
}

const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

// Match by GUID first so a renamed project keeps its entry even if a new project takes its old name.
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

export interface ProjectPick {
  tracked: boolean;
  team: string;
}

export function withTrackedProjects(
  settings: Settings,
  rows: ProjectRow[],
  picks: ReadonlyMap<string, ProjectPick>,
): Settings {
  return planTracking(settings, rows, picks).next;
}

export interface TrackingPlan {
  next: Settings;
  keptIds: ReadonlyMap<string, string>;
}

export function planTracking(
  settings: Settings,
  rows: ProjectRow[],
  picks: ReadonlyMap<string, ProjectPick>,
): TrackingPlan {
  const keptIds = new Map<string, string>();
  const pick = (r: ProjectRow): ProjectPick =>
    picks.get(r.id) ?? { tracked: r.entry !== null, team: r.entry?.team ?? '' };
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
    // Keep active_project aligned when a provisional entry adopts its server GUID.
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

export function untrackedProjects(settings: Settings, plan: TrackingPlan): ProjectEntry[] {
  return settings.projects.filter((p) => !plan.keptIds.has(p.id));
}

export interface ProfileUse {
  name: string;
  source: 'pinned' | 'process_default' | 'collection_default';
  others: number;
  process: boolean;
}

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
  const template = project.process_template_id;
  const process = !!template && settings.process_defaults[template] === r.profileId;
  return { name, source: r.source, others, process };
}

export function profileUseText(use: ProfileUse | null): string {
  if (!use) return 'No profile yet';
  // Projects that adomap does not know can use a process profile too.
  const alone = use.process ? 'process profile' : 'this project only';
  const how = use.others === 0 ? alone : `shared with ${use.others} other project${use.others === 1 ? '' : 's'}`;
  const via = use.source === 'collection_default' ? ', collection default' : use.source === 'pinned' ? ', pinned' : '';
  return `${use.name} (${how}${via})`;
}

export function teamOptions(teams: readonly TeamInfo[], saved: string): Array<[string, string]> {
  const opts: Array<[string, string]> = [['', 'Whole project']];
  for (const t of [...teams].sort((a, b) => a.name.localeCompare(b.name)))
    opts.push([t.name, t.is_default ? `${t.name} (default)` : t.name]);
  if (saved && !opts.some(([v]) => v === saved)) opts.push([saved, saved]);
  return opts;
}
