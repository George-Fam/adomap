import { appError, isAppError } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { Detection } from '../api/generated/Detection';
import type { Profile } from '../api/generated/Profile';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import type { Snapshot } from '../api/generated/Snapshot';
import type { TeamInfo } from '../api/generated/TeamInfo';
import { redact } from './safety';

/** Called by the bridge before each request; returns a fresh host token. */
export type GetToken = () => Promise<string>;

/**
 * The profile rules of the core (`domain::profile_rules`, `resolve_profile`), the same as the
 * desktop's: JSON strings in and out, synchronous. `settings_json` is a `Settings`, of which
 * only the projects and the defaults are read; `saved_json` is `{ ids, any }`, the ids of the
 * saved profiles (`any`: every id counts as saved). Errors throw a JSON string of `AppError`.
 * See `profileRules.ts` for the typed calls.
 */
export interface ProfileRules {
  /** One `{ profile_id, source }` or `null` per project, in order. */
  resolve_profiles(settings_json: string, saved_json: string): string;
  /** `{ pin, process_template_id }`: what saving `profile_json` for project `project_id` decides. */
  prepare_save(settings_json: string, project_id: string, profile_json: string, saved_json: string): string;
  /** `{ default_profile_id, process_defaults }` after a save, or `null` if they do not change. */
  fill_defaults(settings_json: string, profile_id: string, template: string, saved_json: string): string;
  /** `{ process_defaults, adopted: [{ id, process_template_id }] }`: profiles that take their project's process. */
  adopt_profiles(settings_json: string, profiles_json: string, saved_json: string): string;
  /** Throws if the profile is in use or a default. */
  check_delete(settings_json: string, profile_id: string, saved_json: string): void;
}

/**
 * The wasm bridge (`crates/adomap-wasm`, #26): `adomap-core` over the browser `fetch`. JSON
 * strings in and out, with the types of `src/api/generated/`. Errors reject with a JSON string
 * of `AppError`. The bridge asks for the token through `get_token` on each use and keeps none.
 */
export interface WasmBridge extends ProfileRules {
  /** `Profile[]` JSON. */
  list_presets(): string;
  /**
   * Checks a `Profile` (JSON) before it is saved, with the desktop's rule (`Profile::validate`:
   * format version, at least one level). Returns nothing; throws a JSON string of `AppError`.
   */
  validate_profile(profile_json: string): void;
  /** `Detection` JSON (`{ profile, notes }`). */
  detect_profile(settings_json: string, get_token: GetToken): Promise<string>;
  /** `Snapshot` JSON. */
  fetch_snapshot(settings_json: string, profile_json: string, get_token: GetToken): Promise<string>;
  /** `ProjectInfo[]` JSON: the projects of the collection of `settings_json`. */
  list_projects(settings_json: string, get_token: GetToken): Promise<string>;
  /** `TeamInfo[]` JSON: the teams of project `project_id` (its id). */
  list_teams(settings_json: string, project_id: string, get_token: GetToken): Promise<string>;
}

/**
 * A bridge failure as an `AppError`: the JSON string it rejects with, or anything else wrapped
 * as `unexpected`. The message is always redacted.
 */
export function bridgeError(e: unknown): AppError {
  let err: AppError;
  if (isAppError(e)) err = e;
  else if (typeof e === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(e);
    } catch {
      parsed = undefined;
    }
    err = isAppError(parsed) ? parsed : appError('unexpected', e);
  } else err = appError('unexpected', e instanceof Error ? e.message : String(e));
  return appError(err.code, redact(err.message));
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arrays = (v: Obj, keys: string[]) => keys.every((k) => Array.isArray(v[k]));

/** Minimal shape check of a `Profile`: the fields the page walks first. */
export function isProfile(v: unknown): v is Profile {
  return isObj(v) && typeof v.name === 'string' && arrays(v, ['levels', 'types']) && isObj(v.links) && isObj(v.fields);
}

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
/** Absent (a serde default on the desktop) or a list of strings. */
const optStrings = (v: Obj, k: string) => v[k] === undefined || isStrings(v[k]);
const optString = (v: Obj, k: string) => v[k] === undefined || typeof v[k] === 'string';

/**
 * A profile from a shared document (written by any user, any version): the field types the
 * page relies on are checked, and fields the desktop defaults when absent get that default.
 * Extra fields (a format-1 `wiql_filter`) are kept. Null if it is not a profile.
 */
export function sharedProfile(v: unknown): Profile | null {
  if (!isObj(v) || !isProfile(v) || typeof v.format !== 'number' || !isObj(v.origin)) return null;
  const o = v as unknown as Obj;
  const lists = ['hidden_types', 'hidden_states', 'blocked_states', 'dependency_types'];
  if (!optString(o, 'id') || !optString(o, 'process_template_id') || !lists.every((k) => optStrings(o, k))) return null;
  const levelsOk = v.levels.every((l) => isObj(l) && typeof l.name === 'string' && isStrings(l.types));
  const typesOk = v.types.every(
    (t) =>
      isObj(t) &&
      typeof t.name === 'string' &&
      optString(t as unknown as Obj, 'color') &&
      Array.isArray(t.states) &&
      t.states.every((s) => isObj(s) && typeof s.name === 'string' && optString(s as unknown as Obj, 'color')),
  );
  const links = v.links as unknown as Obj;
  const linksOk =
    typeof links.parent === 'string' &&
    (links.dependencies === undefined ||
      (Array.isArray(links.dependencies) &&
        links.dependencies.every((d) => isObj(d) && strings(d, ['forward', 'reverse']))));
  const fieldsOk = Object.values(v.fields).every((f) => f === null || typeof f === 'string');
  if (!levelsOk || !typesOk || !linksOk || !fieldsOk) return null;
  return {
    ...v,
    id: v.id ?? '',
    types: v.types.map((t) => ({
      ...t,
      color: t.color ?? '',
      states: t.states.map((s) => ({ ...s, color: s.color ?? '' })),
    })),
    links: { ...v.links, dependencies: v.links.dependencies ?? [] },
    process_template_id: v.process_template_id ?? '',
    hidden_types: v.hidden_types ?? [],
    hidden_states: v.hidden_states ?? [],
    blocked_states: v.blocked_states ?? [],
    dependency_types: v.dependency_types ?? [],
  };
}

export function isDetection(v: unknown): v is Detection {
  return isObj(v) && isProfile(v.profile) && Array.isArray(v.notes);
}

export function isSnapshot(v: unknown): v is Snapshot {
  return isObj(v) && arrays(v, ['items', 'dependencies', 'iterations', 'warnings']);
}

export function isProfileList(v: unknown): v is Profile[] {
  return Array.isArray(v) && v.every(isProfile);
}

const strings = (v: Obj, keys: string[]) => keys.every((k) => typeof v[k] === 'string');

export function isProjectList(v: unknown): v is ProjectInfo[] {
  return (
    Array.isArray(v) && v.every((p) => isObj(p) && strings(p, ['id', 'name', 'process_template_id', 'process_name']))
  );
}

export function isTeamList(v: unknown): v is TeamInfo[] {
  return (
    Array.isArray(v) && v.every((t) => isObj(t) && strings(t, ['id', 'name']) && typeof t.is_default === 'boolean')
  );
}

/** Parses and checks a JSON string the bridge returned. A malformed answer is a fixed `unexpected` error. */
export function parseBridgeJson<T>(json: string, check: (v: unknown) => v is T, what: string): T {
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    v = undefined;
  }
  if (!check(v)) {
    throw appError('unexpected', `The wasm bridge returned an unreadable ${what}.`);
  }
  return v;
}
