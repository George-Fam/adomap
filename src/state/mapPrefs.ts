import type { Profile } from '../api/generated/Profile';
import type { MapOptions } from '../domain/mapModel';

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
