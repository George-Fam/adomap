import type { Profile } from '../api/generated/Profile';
import type { MapOptions } from '../domain/mapModel';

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

// Stored by level name so a reordered or edited profile still resolves.
export interface LevelPrefs {
  group?: string;
  card?: string;
}

export function levelOptions(profile: Profile, prefs: LevelPrefs): MapOptions {
  const index = (name: string | undefined): number | undefined => {
    if (name === undefined) return undefined;
    const i = profile.levels.findIndex((l) => l.name === name);
    return i < 0 ? undefined : i;
  };
  return { groupLevel: index(prefs.group), cardLevel: index(prefs.card) };
}

// Shared with the 0.5 saved view key; group item ids are unique in the collection, and null is the Ungrouped row.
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

export interface WavePrefs {
  capUnit: 'none' | 'cards' | 'points';
  // Kept when capUnit is 'none' so switching back restores it.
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
