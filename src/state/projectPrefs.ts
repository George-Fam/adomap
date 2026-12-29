import { parseUnit, type BurndownUnit } from '../domain/pace/unit';
import { openedView, savedView, type SavedView, type StatusFilter } from '../domain/workspace';
import type { LevelPrefs } from './mapPrefs';

// Local browser storage only; never sent to the host as part of Settings.
export const PROJECT_PREFS_KEY = 'adomap.projects';
// 0.5 global keys: read once on upgrade and never deleted.
const LEGACY_VIEW_KEY = 'adomap.view';
const LEGACY_LEVELS_KEY = 'adomap.mapLevels';

export interface ProjectFilters {
  status: StatusFilter;
  readyOnly: boolean;
  priority: number | null;
}

export interface PacePrefs {
  open: boolean;
  overlays: string[];
  workingOnly: boolean;
  teamsOpen: boolean;
  unit: BurndownUnit;
}

export type SnoozeKind = 'sprint' | 'sprintEnd' | 'change' | 'weeks';

export interface Snooze {
  kind: SnoozeKind;
  until: string | null;
  // Item's changed timestamp captured at snooze time; set only when kind is 'change'.
  changed: string | null;
}

export interface ProjectMemory {
  view?: SavedView;
  levels?: LevelPrefs;
  filters?: Partial<ProjectFilters>;
  sprint?: string;
  pace?: Partial<PacePrefs>;
  collapsed?: Array<number | null>;
  snoozes?: Readonly<Record<string, Snooze>>;
  // Focus in Waves, once somebody switched it; absent, Waves decides by the number of cards.
  focus?: boolean;
}

export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

interface Stored {
  projects: Record<string, ProjectMemory>;
  legacy?: ProjectMemory;
  hint?: boolean;
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : undefined;
}

function bool(v: unknown): boolean | undefined {
  return typeof v === 'boolean' ? v : undefined;
}

function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

function nonEmpty<T extends object>(o: T | undefined): T | undefined {
  return o && Object.keys(o).length > 0 ? o : undefined;
}

function readLevels(v: unknown): LevelPrefs | undefined {
  const o = obj(v);
  return o ? nonEmpty(compact({ group: str(o.group), card: str(o.card) })) : undefined;
}

const SNOOZE_KINDS: readonly SnoozeKind[] = ['sprint', 'sprintEnd', 'change', 'weeks'];

function readSnoozes(v: unknown): Record<string, Snooze> | undefined {
  const out: Record<string, Snooze> = {};
  for (const [id, raw] of Object.entries(obj(v) ?? {})) {
    const s = obj(raw);
    const kind = SNOOZE_KINDS.find((k) => k === s?.kind);
    const until = str(s?.until) ?? null;
    const changed = str(s?.changed) ?? null;
    if (/^\d+$/.test(id) && kind && (kind === 'change' ? changed : until) !== null) out[id] = { kind, until, changed };
  }
  return nonEmpty(out);
}

export function readMemory(v: unknown): ProjectMemory {
  const o = obj(v) ?? {};
  const f = obj(o.filters);
  const p = obj(o.pace);
  const collapsed = Array.isArray(o.collapsed)
    ? o.collapsed.filter((x): x is number | null => x === null || typeof x === 'number')
    : undefined;
  const status: StatusFilter | undefined =
    f?.status === 'all' || f?.status === 'open' || f?.status === 'done' ? f.status : undefined;
  const priority = f?.priority === null || typeof f?.priority === 'number' ? f.priority : undefined;
  const overlays = Array.isArray(p?.overlays)
    ? p.overlays.filter((x): x is string => typeof x === 'string')
    : undefined;
  return compact({
    view: savedView(o.view),
    levels: readLevels(o.levels),
    filters: f ? nonEmpty(compact({ status, readyOnly: bool(f.readyOnly), priority })) : undefined,
    sprint: str(o.sprint),
    snoozes: readSnoozes(o.snoozes),
    pace: p
      ? nonEmpty(
          compact({
            open: bool(p.open),
            overlays,
            workingOnly: bool(p.workingOnly),
            teamsOpen: bool(p.teamsOpen),
            unit: parseUnit(p.unit),
          }),
        )
      : undefined,
    collapsed,
    focus: bool(o.focus),
  });
}

function parse(raw: string | null): unknown {
  if (raw === null) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function legacyMemory(storage: KeyValueStorage): ProjectMemory | undefined {
  const view = savedView(obj(parse(storage.getItem(LEGACY_VIEW_KEY)))?.view);
  const levels = readLevels(parse(storage.getItem(LEGACY_LEVELS_KEY)));
  return nonEmpty(compact({ view, levels }));
}

function defaultStorage(): KeyValueStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

export function createProjectMemory(storage: KeyValueStorage | null = defaultStorage()) {
  let stored: Stored = { projects: {} };
  const raw = obj(parse(storage?.getItem(PROJECT_PREFS_KEY) ?? null));
  if (raw) {
    const projects: Record<string, ProjectMemory> = {};
    for (const [id, m] of Object.entries(obj(raw.projects) ?? {})) projects[id] = readMemory(m);
    stored = compact({ projects, legacy: raw.legacy ? readMemory(raw.legacy) : undefined, hint: bool(raw.hint) });
  } else if (storage) {
    const legacy = legacyMemory(storage);
    stored = compact({ projects: {}, legacy, hint: legacy?.view !== undefined ? true : undefined });
    save();
  }

  function save(): void {
    try {
      storage?.setItem(PROJECT_PREFS_KEY, JSON.stringify(stored));
    } catch {
      /* storage unavailable: the choice lasts for this session only */
    }
  }

  function find(id: string): ProjectMemory | undefined {
    return Object.hasOwn(stored.projects, id) ? stored.projects[id] : undefined;
  }

  function remember(projectId: string, patch: ProjectMemory): void {
    const cur = find(projectId) ?? {};
    const merged = readMemory({
      ...cur,
      ...patch,
      levels: { ...cur.levels, ...patch.levels },
      filters: { ...cur.filters, ...patch.filters },
      pace: { ...cur.pace, ...patch.pace },
    });
    stored = { ...stored, projects: { ...stored.projects, [projectId]: merged } };
    save();
  }

  return {
    recall(projectId: string): ProjectMemory {
      const own = find(projectId);
      if (own) return structuredClone(own);
      if (!stored.legacy) return {};
      const legacy = stored.legacy;
      stored = compact({ ...stored, legacy: undefined, projects: { ...stored.projects, [projectId]: legacy } });
      save();
      return structuredClone(legacy);
    },
    remember,
    // Runs once this project has opened: stores the current view name in place of a removed one (map, blockers).
    // Not done on read because the page also reads memory early to preload the view, and would lose the filter the old name stood for.
    // Left as the old name, a removed view that stood for a view plus a filter forces that filter at every start.
    settleView(projectId: string): void {
      const saved = find(projectId)?.view;
      if (saved === undefined) return;
      const { view } = openedView(saved);
      if (view !== saved) remember(projectId, { view });
    },
    rename(fromId: string, toId: string): void {
      const m = find(fromId);
      if (!m || fromId === toId || find(toId)) return;
      const projects = Object.fromEntries(Object.entries(stored.projects).filter(([id]) => id !== fromId));
      projects[toId] = m;
      stored = { ...stored, projects };
      save();
    },
    hasUpgradeHint(): boolean {
      return stored.hint === true;
    },
    takeUpgradeHint(): boolean {
      if (!stored.hint) return false;
      stored = compact({ ...stored, hint: undefined });
      save();
      return true;
    },
  };
}

export const PROCESS_CHECK_KEY = 'adomap.processCheck';

export interface ProcessCheckRecord {
  // The local day of the last try and the process it was for.
  day: string;
  process: string;
  // Hashes of the starting points that a check was tried for on that day.
  tried: string[];
  // Hashes of the starting points that are not newer than the last answer of the server. Windows can show different ones.
  starts: string[];
  // That answer, only while there is something to ask.
  found?: unknown;
}

// Personal: when a project was last checked, and what that found. Read and written per call: two windows can be open.
export function createCheckMemory(storage: KeyValueStorage | null = defaultStorage()) {
  // Counts when the storage is not available, or full.
  const session = new Map<string, ProcessCheckRecord>();

  function read(): Record<string, unknown> {
    try {
      return obj(parse(storage?.getItem(PROCESS_CHECK_KEY) ?? null)) ?? {};
    } catch {
      return {};
    }
  }

  return {
    recall(projectId: string): ProcessCheckRecord | null {
      const kept = session.get(projectId);
      if (kept) return kept;
      const all = read();
      const o = Object.hasOwn(all, projectId) ? obj(all[projectId]) : undefined;
      const [day, process] = [str(o?.day), str(o?.process)];
      if (day === undefined || process === undefined) return null;
      const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
      return compact({ day, process, tried: list(o?.tried), starts: list(o?.starts), found: obj(o?.found) });
    },
    remember(projectId: string, record: ProcessCheckRecord): void {
      session.delete(projectId);
      try {
        if (!storage) throw new Error('no storage');
        storage.setItem(PROCESS_CHECK_KEY, JSON.stringify({ ...read(), [projectId]: record }));
      } catch {
        session.set(projectId, record);
      }
    },
  };
}

// Separate key read and written per call so it never races createProjectMemory.
export const REDETECT_DISMISSED_KEY = 'adomap.redetectDismissed';
export const DEFAULT_PROFILE_DISMISSED_KEY = 'adomap.defaultProfileDismissed';

export function createRedetectMemory(
  storage: KeyValueStorage | null = defaultStorage(),
  storageKey = REDETECT_DISMISSED_KEY,
) {
  // Fallback when storage is unavailable.
  let session: Record<string, string[]> = {};

  function read(): Record<string, string[]> {
    let raw: Record<string, unknown> = {};
    try {
      raw = obj(parse(storage?.getItem(storageKey) ?? null)) ?? {};
    } catch {
      /* storage unavailable: this session's choices only */
    }
    // What this session dismissed counts even if it could not be written.
    const out: Record<string, string[]> = { ...session };
    for (const [project, ids] of Object.entries(raw)) {
      const kept = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string') : [];
      const own = Object.hasOwn(out, project) ? (out[project] ?? []) : [];
      out[project] = [...kept, ...own.filter((x) => !kept.includes(x))];
    }
    return out;
  }

  return {
    isDismissed(projectId: string, profileId: string): boolean {
      const all = read();
      return Object.hasOwn(all, projectId) && (all[projectId] ?? []).includes(profileId);
    },
    dismiss(projectId: string, profileId: string): void {
      const all = read();
      const ids = Object.hasOwn(all, projectId) ? (all[projectId] ?? []) : [];
      if (ids.includes(profileId)) return;
      session = { ...all, [projectId]: [...ids, profileId] };
      try {
        storage?.setItem(storageKey, JSON.stringify(session));
      } catch {
        /* storage unavailable: dismissed for this session only */
      }
    },
  };
}
