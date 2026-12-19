import type { Profile } from '../api/generated/Profile';
import type { ProfileSource } from '../api/generated/ProfileSource';
import type { ProjectEntry } from '../api/generated/ProjectEntry';
import type { Settings } from '../api/generated/Settings';
import { DEFAULT_SETTINGS, projectEntry } from '../domain/settings';
import { bridgeError, type ProfileRules } from './bridge';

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

const parsed = <T>(fn: () => string): T => run(() => JSON.parse(fn()) as T);

/**
 * The profile rules of the core through the wasm bridge (`ProfileRules`), typed: the same rules
 * as the desktop's `AppService`. The extension keeps its own storage and conflict handling.
 */
export function createProfileRules(bridge: ProfileRules) {
  return {
    /** The profile each of `projects` uses: pinned, else its process's default, else the collection default. */
    resolve(d: CollectionDefaults, projects: RuleProject[], saved: Saved): (ResolvedProfile | null)[] {
      const out = parsed<({ profile_id: string; source: ProfileSource } | null)[]>(() =>
        bridge.resolve_profiles(settingsJson(d, projects), savedJson(saved)),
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
      return parsed(() =>
        bridge.prepare_save(settingsJson(d, [project]), project.id, JSON.stringify(profile), savedJson(saved)),
      );
    },

    /** The defaults after `profileId` was saved for the process `template`; null if they do not change. */
    fillDefaults(d: CollectionDefaults, profileId: string, template: string, saved: Saved): CollectionDefaults | null {
      return parsed(() => bridge.fill_defaults(settingsJson(d, []), profileId, template, savedJson(saved)));
    },

    /** The profiles of `profiles` that take the process of their project, and the process defaults after that. */
    adopt(
      d: CollectionDefaults,
      projects: RuleProject[],
      profiles: Profile[],
      saved: Saved,
    ): { process_defaults: Record<string, string>; adopted: Adopted[] } {
      return parsed(() => bridge.adopt_profiles(settingsJson(d, projects), JSON.stringify(profiles), savedJson(saved)));
    },

    /** Throws an `AppError` if a project of `projects` uses the profile, or it is a default in `d`. */
    checkDelete(d: CollectionDefaults, projects: RuleProject[], id: string, saved: Saved): void {
      run(() => bridge.check_delete(settingsJson(d, projects), id, savedJson(saved)));
    },
  };
}
