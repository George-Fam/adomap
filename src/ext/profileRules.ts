import type { Profile } from '../api/generated/Profile';
import type { ProfileSource } from '../api/generated/ProfileSource';
import type { ProjectEntry } from '../api/generated/ProjectEntry';
import type { Settings } from '../api/generated/Settings';
import { DEFAULT_SETTINGS, projectEntry } from '../domain/settings';
import { bridgeError, parseBridgeJson, type ProfileRules } from './bridge';

/** The collection default and the process defaults. */
export interface CollectionDefaults {
  default_profile_id: string | null;
  process_defaults: Record<string, string>;
}

/** The ids of the saved profiles. `any`: every id counts as saved (a document re-read may name newer ones). */
export interface Saved {
  ids: Iterable<string>;
  any?: boolean;
}

/** How a project's profile was found, as `resolve_profile` says it. */
export interface ResolvedProfile {
  profileId: string;
  source: ProfileSource;
}

/** What a rule reads of a project. */
export type RuleProject = Pick<ProjectEntry, 'id' | 'name' | 'profile_id' | 'process_template_id'>;

/** A profile that took its project's process (`adopt`). */
interface Adopted {
  id: string;
  process_template_id: string;
}

function settingsJson(d: CollectionDefaults, projects: RuleProject[]): string {
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    projects: projects.map((p) =>
      projectEntry(p.id, p.name, { profile_id: p.profile_id, process_template_id: p.process_template_id }),
    ),
    process_defaults: d.process_defaults,
    default_profile_id: d.default_profile_id,
  };
  return JSON.stringify(settings);
}

const savedJson = (s: Saved): string => JSON.stringify({ ids: [...s.ids], any: s.any ?? false });

/** Runs a rule; a failure is an `AppError` (redacted). */
function run<T>(fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    throw bridgeError(e);
  }
}

/** Runs a rule and checks the shape of its JSON result: a stale wasm package is a clear error. */
const parsed = <T>(fn: () => string, check: (v: unknown) => v is T, what: string): T =>
  parseBridgeJson(run(fn), check, what);

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const SOURCES: readonly ProfileSource[] = ['pinned', 'process_default', 'collection_default'];
const isIdMap = (v: unknown): v is Record<string, string> =>
  isObj(v) && Object.values(v).every((x) => typeof x === 'string');

type ResolvedJson = { profile_id: string; source: ProfileSource } | null;
const isResolvedList = (v: unknown): v is ResolvedJson[] =>
  Array.isArray(v) &&
  v.every(
    (r) => r === null || (isObj(r) && typeof r.profile_id === 'string' && SOURCES.includes(r.source as ProfileSource)),
  );
const isSaveDecision = (v: unknown): v is { pin: boolean; process_template_id: string } =>
  isObj(v) && typeof v.pin === 'boolean' && typeof v.process_template_id === 'string';
const isDefaultsOrNull = (v: unknown): v is CollectionDefaults | null =>
  v === null ||
  (isObj(v) &&
    (v.default_profile_id === null || typeof v.default_profile_id === 'string') &&
    isIdMap(v.process_defaults));
const isAdoption = (v: unknown): v is { process_defaults: Record<string, string>; adopted: Adopted[] } =>
  isObj(v) &&
  isIdMap(v.process_defaults) &&
  Array.isArray(v.adopted) &&
  v.adopted.every((a) => isObj(a) && typeof a.id === 'string' && typeof a.process_template_id === 'string');

/** The message of the core's delete refusal (`profile_rules::IN_USE`). */
const IN_USE = 'This profile is in use or is a default profile: it cannot be deleted.';

/**
 * The profile rules of the core through the wasm bridge (`ProfileRules`), typed: the same rules
 * as the desktop's `AppService`. The extension keeps its own storage and conflict handling.
 */
export function createProfileRules(bridge: ProfileRules) {
  return {
    /** The profile each of `projects` uses: pinned, else its process's default, else the collection default. */
    resolve(d: CollectionDefaults, projects: RuleProject[], saved: Saved): (ResolvedProfile | null)[] {
      const out = parsed(
        () => bridge.resolve_profiles(settingsJson(d, projects), savedJson(saved)),
        isResolvedList,
        'profile resolution',
      );
      return out.map((r) => (r ? { profileId: r.profile_id, source: r.source } : null));
    },

    /**
     * What saving `profile` for `project` decides first: whether it is pinned there, and its
     * process template id (a new profile takes the project's when it names none).
     */
    prepareSave(
      d: CollectionDefaults,
      project: RuleProject,
      profile: Profile,
      saved: Saved,
    ): { pin: boolean; process_template_id: string } {
      return parsed(
        () => bridge.prepare_save(settingsJson(d, [project]), project.id, JSON.stringify(profile), savedJson(saved)),
        isSaveDecision,
        'save decision',
      );
    },

    /** The defaults after `profileId` was saved for the process `template`; null if they do not change. */
    fillDefaults(d: CollectionDefaults, profileId: string, template: string, saved: Saved): CollectionDefaults | null {
      return parsed(
        () => bridge.fill_defaults(settingsJson(d, []), profileId, template, savedJson(saved)),
        isDefaultsOrNull,
        'default profiles',
      );
    },

    /** The profiles of `profiles` that take the process of their project, and the process defaults after that. */
    adopt(
      d: CollectionDefaults,
      projects: RuleProject[],
      profiles: Profile[],
      saved: Saved,
    ): { process_defaults: Record<string, string>; adopted: Adopted[] } {
      return parsed(
        () => bridge.adopt_profiles(settingsJson(d, projects), JSON.stringify(profiles), savedJson(saved)),
        isAdoption,
        'profile adoption',
      );
    },

    /** Throws an `AppError` if a project of `projects` uses the profile, or it is a default in `d`. */
    checkDelete(d: CollectionDefaults, projects: RuleProject[], id: string, saved: Saved): void {
      run(() => bridge.check_delete(settingsJson(d, projects), id, savedJson(saved)));
    },

    /**
     * Whether a project of `projects` uses the profile, or it is a default in `d` (the refusal of
     * `checkDelete`). Any other failure of the rule is thrown.
     */
    inUse(d: CollectionDefaults, projects: RuleProject[], id: string, saved: Saved): boolean {
      try {
        this.checkDelete(d, projects, id, saved);
        return false;
      } catch (e) {
        const err = bridgeError(e);
        if (err.code === 'invalid_input' && err.message === IN_USE) return true;
        throw err;
      }
    },
  };
}
