import { viewMode, type StatusFilter, type ViewMode } from '../domain/workspace';
import type { LevelPrefs } from './mapPrefs';

/**
 * Page preferences remembered per project (#58), in this browser's local storage, keyed by the
 * project id (`ProjectEntry.id`). Not part of `Settings`: nothing here goes to the host.
 */
export const PROJECT_PREFS_KEY = 'adomap.projects';
/** The global saved view and levels of 0.5 and before. Read once, on upgrade; never removed. */
const LEGACY_VIEW_KEY = 'adomap.view';
const LEGACY_LEVELS_KEY = 'adomap.mapLevels';

/** The toolbar filters remembered per project. The search text is not remembered. */
export interface ProjectFilters {
  status: StatusFilter;
  readyOnly: boolean;
  /** Priority value, or null for any. */
  priority: number | null;
}

/** The Sprint view's Pace choices. */
export interface PacePrefs {
  /** The Pace section is open. */
  open: boolean;
  /** The burndown's overlays that are on (the Sprint view's own names). */
  overlays: string[];
  /** "Working days only". */
  workingOnly: boolean;
  /** The velocity chart's "By team" disclosure is open. */
  teamsOpen: boolean;
}

/**
 * What a project remembers. Every part is optional: an absent one takes the page's default
 * (no view: `DEFAULT_VIEW`; no card level: `highestLevelWithCards`). The selected item is not
 * remembered.
 */
export interface ProjectMemory {
  view?: ViewMode;
  /** Rows and Cards, by level name. */
  levels?: LevelPrefs;
  filters?: Partial<ProjectFilters>;
  /** The selected sprint, by iteration path. */
  sprint?: string;
  pace?: Partial<PacePrefs>;
}

/** The part of `Storage` the memory uses, so tests can pass their own. */
export type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem'>;

interface Stored {
  projects: Record<string, ProjectMemory>;
  /** The 0.5 global saved view and levels, until the first project opened after the upgrade takes them. */
  legacy?: ProjectMemory;
  /** The one-time "your saved view was kept" hint is still to show. */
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

/** Drops the undefined entries, so a stored memory holds only what was set. */
function compact<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T;
}

/** `o` unless it has no key. */
function nonEmpty<T extends object>(o: T | undefined): T | undefined {
  return o && Object.keys(o).length > 0 ? o : undefined;
}

function readLevels(v: unknown): LevelPrefs | undefined {
  const o = obj(v);
  return o ? nonEmpty(compact({ group: str(o.group), card: str(o.card) })) : undefined;
}

/** A memory read from storage: unknown or ill-typed parts are dropped. */
export function readMemory(v: unknown): ProjectMemory {
  const o = obj(v) ?? {};
  const f = obj(o.filters);
  const p = obj(o.pace);
  const status: StatusFilter | undefined =
    f?.status === 'all' || f?.status === 'open' || f?.status === 'done' ? f.status : undefined;
  const priority = f?.priority === null || typeof f?.priority === 'number' ? f.priority : undefined;
  const overlays = Array.isArray(p?.overlays)
    ? p.overlays.filter((x): x is string => typeof x === 'string')
    : undefined;
  return compact({
    view: viewMode(o.view),
    levels: readLevels(o.levels),
    filters: f ? nonEmpty(compact({ status, readyOnly: bool(f.readyOnly), priority })) : undefined,
    sprint: str(o.sprint),
    pace: p
      ? nonEmpty(
          compact({ open: bool(p.open), overlays, workingOnly: bool(p.workingOnly), teamsOpen: bool(p.teamsOpen) }),
        )
      : undefined,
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

/** The 0.5 global choices as a memory, or undefined when none was saved. */
function legacyMemory(storage: KeyValueStorage): ProjectMemory | undefined {
  const view = viewMode(obj(parse(storage.getItem(LEGACY_VIEW_KEY)))?.view);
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

/**
 * The per-project memory over `storage` (default `localStorage`; null keeps it for the session).
 * Never throws: an unreadable store reads as empty, a failed write keeps the choice for the session.
 *
 * Upgrade: the first time it runs with nothing under `PROJECT_PREFS_KEY`, the 0.5 global saved
 * view and levels are kept; the first project recalled takes them (other projects open on the
 * defaults) and, when a view was saved, `takeUpgradeHint` answers true once.
 */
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

  /** What `id` remembers, own keys only. */
  function find(id: string): ProjectMemory | undefined {
    return Object.hasOwn(stored.projects, id) ? stored.projects[id] : undefined;
  }

  /** Merges `patch` into what `projectId` remembers (`filters`, `levels` and `pace` part by part). */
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
    /**
     * What `projectId` remembers; `{}` on its first open. The first project recalled after the
     * upgrade takes the 0.5 global choices.
     */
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
    /** Sets the Cards level of `projectId`, by level name (Map's first open, a Cards choice). */
    setCardLevel(projectId: string, levelName: string): void {
      remember(projectId, { levels: { card: levelName } });
    },
    /**
     * Moves the memory of `fromId` to `toId` (a provisional `local-…` id replaced by the
     * project's GUID). Nothing changes when `toId` already remembers something.
     */
    rename(fromId: string, toId: string): void {
      const m = find(fromId);
      if (!m || fromId === toId || find(toId)) return;
      const projects = Object.fromEntries(Object.entries(stored.projects).filter(([id]) => id !== fromId));
      projects[toId] = m;
      stored = { ...stored, projects };
      save();
    },
    /** Whether the one-time hint is due (`takeUpgradeHint` not called yet); reads only. */
    hasUpgradeHint(): boolean {
      return stored.hint === true;
    },
    /** True once after an upgrade that kept a saved view, for the one-time hint; false after. */
    takeUpgradeHint(): boolean {
      if (!stored.hint) return false;
      stored = compact({ ...stored, hint: undefined });
      save();
      return true;
    },
  };
}

/**
 * Profiles whose re-detect prompt (`domain/profileUpgrade.redetectFields`) is not shown again,
 * per project: dismissed, or detected from the prompt. Under its own key, read and written on
 * each call, so it never races the workspace's memory (`createProjectMemory`) over the same store.
 */
export const REDETECT_DISMISSED_KEY = 'adomap.redetectDismissed';

/** The dismissed re-detect prompts over `storage` (default `localStorage`; null: none is kept). */
export function createRedetectMemory(storage: KeyValueStorage | null = defaultStorage()) {
  /** What this session dismissed, kept when the store is unavailable. */
  let session: Record<string, string[]> = {};

  function read(): Record<string, string[]> {
    let raw: Record<string, unknown> = {};
    try {
      raw = obj(parse(storage?.getItem(REDETECT_DISMISSED_KEY) ?? null)) ?? {};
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
    /** Whether the prompt for `profileId` was dismissed in `projectId`. */
    isDismissed(projectId: string, profileId: string): boolean {
      const all = read();
      return Object.hasOwn(all, projectId) && (all[projectId] ?? []).includes(profileId);
    },
    /** Hides the prompt for `profileId` in `projectId` from now on. */
    dismiss(projectId: string, profileId: string): void {
      const all = read();
      const ids = Object.hasOwn(all, projectId) ? (all[projectId] ?? []) : [];
      if (ids.includes(profileId)) return;
      session = { ...all, [projectId]: [...ids, profileId] };
      try {
        storage?.setItem(REDETECT_DISMISSED_KEY, JSON.stringify(session));
      } catch {
        /* storage unavailable: dismissed for this session only */
      }
    },
  };
}
