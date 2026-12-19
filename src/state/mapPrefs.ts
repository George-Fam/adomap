import type { Profile } from '../api/generated/Profile';
import type { MapOptions } from '../domain/mapModel';
import { VIEWS, type ViewMode } from '../domain/workspace';

const KEY = 'adomap.mapLevels';

/** The stored object under `key`; empty when nothing usable is stored. */
function readPrefs(key: string): Record<string, unknown> {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
    return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function writePrefs(key: string, prefs: object): void {
  try {
    localStorage.setItem(key, JSON.stringify(prefs));
  } catch {
    /* storage unavailable: the choice lasts for this session only */
  }
}

/** The chosen row and card levels, by level name so a reordered or edited profile still resolves. */
export interface LevelPrefs {
  group?: string;
  card?: string;
}

export function loadLevelPrefs(): LevelPrefs {
  const { group, card } = readPrefs(KEY);
  return {
    group: typeof group === 'string' ? group : undefined,
    card: typeof card === 'string' ? card : undefined,
  };
}

export function saveLevelPrefs(prefs: LevelPrefs): void {
  writePrefs(KEY, prefs);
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
  const o = readPrefs(VIEW_KEY);
  const collapsed = Array.isArray(o.collapsed)
    ? o.collapsed.filter((x): x is number | null => x === null || typeof x === 'number')
    : [];
  const view = VIEWS.find(([v]) => v === o.view)?.[0] ?? 'rollup';
  return { view, collapsed };
}

export function saveViewPrefs(prefs: ViewPrefs): void {
  writePrefs(VIEW_KEY, prefs);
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
  const o = readPrefs(WAVES_KEY);
  const capUnit = o.capUnit === 'cards' || o.capUnit === 'points' ? o.capUnit : 'none';
  const capLimit =
    typeof o.capLimit === 'number' && Number.isFinite(o.capLimit) && o.capLimit > 0
      ? o.capLimit
      : DEFAULT_WAVE_PREFS.capLimit;
  return { capUnit, capLimit };
}

export function saveWavePrefs(prefs: WavePrefs): void {
  writePrefs(WAVES_KEY, prefs);
}
