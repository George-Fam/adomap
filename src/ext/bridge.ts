import { appError, errorText, isAppError } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { Profile } from '../api/generated/Profile';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { Snapshot } from '../api/generated/Snapshot';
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
  /**
   * A profile as the extension stored it (any version), read by the core as `adomap-cli` reads it
   * (`extension_data::upgrade_profile`): serde defaults filled, a format-1 profile upgraded, then
   * checked. `StoredProfileRead` JSON, or `null` if it is no valid profile.
   */
  read_stored_profile(profile_json: string): string;
  /**
   * Checks a `HistoryRequest` (JSON) as `fetch_history` does (`domain::history::plan`), without
   * fetching. Returns nothing; throws a JSON string of `AppError`.
   */
  check_history_request(request_json: string): void;
  /** `Detection` JSON (`{ profile, notes }`). */
  detect_profile(settings_json: string, get_token: GetToken): Promise<string>;
  /** `Snapshot` JSON. */
  fetch_snapshot(settings_json: string, profile_json: string, get_token: GetToken): Promise<string>;
  /** `HistoryResult` JSON for `request_json` (a `HistoryRequest`). No cache in the bridge. */
  fetch_history(
    settings_json: string,
    profile_json: string,
    request_json: string,
    get_token: GetToken,
  ): Promise<string>;
  /** `ProjectInfo[]` JSON: the projects of the collection of `settings_json`. */
  list_projects(settings_json: string, get_token: GetToken): Promise<string>;
  /** `TeamInfo[]` JSON: the teams of project `project_id` (its id). */
  list_teams(settings_json: string, project_id: string, get_token: GetToken): Promise<string>;
  /**
   * `ProfileFill` JSON: `profile_json` with its new optional fields filled from the project's
   * field list (`profile_rules::fill_new_fields`). `fields_json`: the list kept for the process
   * (a JSON array), or `null` to read it (one `GET`, only while a new field is unset).
   */
  fill_profile_fields(
    settings_json: string,
    profile_json: string,
    fields_json: string,
    get_token: GetToken,
  ): Promise<string>;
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
  } else err = appError('unexpected', errorText(e));
  return appError(err.code, redact(err.message));
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const arrays = (v: Obj, keys: string[]) => keys.every((k) => Array.isArray(v[k]));

/** A stored profile as the core reads it: `overlay` holds a format-1 profile's WIQL filter, else null. */
export interface StoredProfileRead {
  profile: Profile;
  overlay: ProjectOverlay | null;
}

/**
 * A profile from a shared document (written by any user, any version), through the bridge
 * (`read_stored_profile`): the core fills its serde defaults and upgrades it, so no field list is
 * kept here. Null if it is not a valid profile.
 */
export function readStoredProfile(
  bridge: Pick<WasmBridge, 'read_stored_profile'>,
  raw: unknown,
): StoredProfileRead | null {
  try {
    return JSON.parse(bridge.read_stored_profile(JSON.stringify(raw ?? null))) as StoredProfileRead | null;
  } catch {
    return null;
  }
}

/** Minimal shape check of a cached `Snapshot` (IndexedDB, written by any version): its lists. */
export function isSnapshot(v: unknown): v is Snapshot {
  return isObj(v) && arrays(v, ['items', 'dependencies', 'iterations', 'warnings']);
}

/**
 * Parses a JSON string the bridge returned: the types of `src/api/generated/`, from the same
 * build, so they are not checked again. Unreadable JSON is a fixed `unexpected` error.
 */
export function parseBridgeJson<T>(json: string, what: string): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    throw appError('unexpected', `The wasm bridge returned an unreadable ${what}.`);
  }
}
