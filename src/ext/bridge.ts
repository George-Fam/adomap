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
 * The wasm bridge (`crates/adomap-wasm`, #26): `adomap-core` over the browser `fetch`. JSON
 * strings in and out, with the types of `src/api/generated/`. Errors reject with a JSON string
 * of `AppError`. The bridge asks for the token through `get_token` on each use and keeps none.
 */
export interface WasmBridge {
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

function isAppError(v: unknown): v is AppError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as AppError).code === 'string' &&
    typeof (v as AppError).message === 'string'
  );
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
    err = isAppError(parsed) ? parsed : { code: 'unexpected', message: e };
  } else err = { code: 'unexpected', message: e instanceof Error ? e.message : String(e) };
  return { code: err.code, message: redact(err.message) };
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arrays = (v: Obj, keys: string[]) => keys.every((k) => Array.isArray(v[k]));

/** Minimal shape check of a `Profile`: the fields the page walks first. */
export function isProfile(v: unknown): v is Profile {
  return isObj(v) && typeof v.name === 'string' && arrays(v, ['levels', 'types']) && isObj(v.links) && isObj(v.fields);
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
    const err: AppError = { code: 'unexpected', message: `The wasm bridge returned an unreadable ${what}.` };
    throw err;
  }
  return v;
}
