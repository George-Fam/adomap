import type { Profile } from '../api/generated/Profile';
import type { MapOptions } from '../domain/mapModel';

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

/**
 * The chosen row and card levels, by level name so a reordered or edited profile still resolves.
 * Remembered per project (`state/projectPrefs`).
 */
export interface LevelPrefs {
  group?: string;
  card?: string;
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

/**
 * The collapsed map rows, kept between launches for every project (group item ids are unique in the
 * collection; `null` is the "Ungrouped" row). Stored beside the 0.5 saved view, which stays as it is.
 */
const COLLAPSED_KEY = 'adomap.view';

export function loadCollapsed(): Array<number | null> {
  const o = readPrefs(COLLAPSED_KEY);
  return Array.isArray(o.collapsed)
    ? o.collapsed.filter((x): x is number | null => x === null || typeof x === 'number')
    : [];
}

export function saveCollapsed(collapsed: Array<number | null>): void {
  writePrefs(COLLAPSED_KEY, { ...readPrefs(COLLAPSED_KEY), collapsed });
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
