import type { Profile } from '../api/generated/Profile';
import type { MapOptions } from '../domain/mapModel';
import { VIEWS, type ViewMode } from '../domain/workspace';

const KEY = 'adomap.mapLevels';

/** The chosen row and card levels, by level name so a reordered or edited profile still resolves. */
export interface LevelPrefs {
  group?: string;
  card?: string;
}

export function loadLevelPrefs(): LevelPrefs {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (typeof raw !== 'object' || raw === null) return {};
    const { group, card } = raw as Record<string, unknown>;
    return {
      group: typeof group === 'string' ? group : undefined,
      card: typeof card === 'string' ? card : undefined,
    };
  } catch {
    return {};
  }
}

export function saveLevelPrefs(prefs: LevelPrefs): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable: the choice lasts for this session only */
  }
}

/** Level indices for the names in `prefs`. A name the profile no longer has falls back to the default. */
export function levelOptions(profile: Profile, prefs: LevelPrefs): MapOptions {
  const index = (name: string | undefined): number | undefined => {
    if (name === undefined) return undefined;
    const i = profile.levels.findIndex((l) => l.name === name);
    return i < 0 ? undefined : i;
  };
  return { groupLevel: index(prefs.group), cardLevel: index(prefs.card) };
}

const VIEW_KEY = 'adomap.view';

/** Display choices kept between launches: the open workspace view (any of `VIEWS`), and the collapsed map rows. */
export interface ViewPrefs {
  view: ViewMode;
  /** Group item ids; `null` is the "Ungrouped" row. */
  collapsed: Array<number | null>;
}

export function loadViewPrefs(): ViewPrefs {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(VIEW_KEY) ?? '{}');
    const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const collapsed = Array.isArray(o.collapsed)
      ? o.collapsed.filter((x): x is number | null => x === null || typeof x === 'number')
      : [];
    const view = VIEWS.find(([v]) => v === o.view)?.[0] ?? 'rollup';
    return { view, collapsed };
  } catch {
    return { view: 'rollup', collapsed: [] };
  }
}

export function saveViewPrefs(prefs: ViewPrefs): void {
  try {
    localStorage.setItem(VIEW_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable: the choice lasts for this session only */
  }
}

const WAVES_KEY = 'adomap.waves';

/** Waves view choices kept between launches: the per-wave limit. Unit `none` is the earliest-start layout. */
export interface WavePrefs {
  capUnit: 'none' | 'cards' | 'points';
  /** Positive; kept when the unit is `none` so switching back restores it. */
  capLimit: number;
}

export const DEFAULT_WAVE_PREFS: WavePrefs = { capUnit: 'none', capLimit: 5 };

export function loadWavePrefs(): WavePrefs {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(WAVES_KEY) ?? '{}');
    const o = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
    const capUnit = o.capUnit === 'cards' || o.capUnit === 'points' ? o.capUnit : 'none';
    const capLimit =
      typeof o.capLimit === 'number' && Number.isFinite(o.capLimit) && o.capLimit > 0
        ? o.capLimit
        : DEFAULT_WAVE_PREFS.capLimit;
    return { capUnit, capLimit };
  } catch {
    return { ...DEFAULT_WAVE_PREFS };
  }
}

export function saveWavePrefs(prefs: WavePrefs): void {
  try {
    localStorage.setItem(WAVES_KEY, JSON.stringify(prefs));
  } catch {
    /* storage unavailable: the choice lasts for this session only */
  }
}
