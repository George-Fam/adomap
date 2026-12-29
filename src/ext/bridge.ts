import { appError, errorText, isAppError } from '../api/client';
import type { AppError } from '../api/generated/AppError';
import type { Profile } from '../api/generated/Profile';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';
import type { Snapshot } from '../api/generated/Snapshot';
import { redact } from './safety';

export type GetToken = () => Promise<string>;
export type SnapshotParts = 'all' | 'burndown' | 'cards' | 'linked_cards';

// Bridge rejects with JSON AppError; asks for the token via get_token per request and never retains it.
export interface WasmBridge {
  list_presets(): string;
  validate_profile(profile_json: string): void;
  read_stored_profile(profile_json: string): string;
  check_history_request(request_json: string): void;
  detect_profile(settings_json: string, get_token: GetToken): Promise<string>;
  check_process(settings_json: string, get_token: GetToken): Promise<string>;
  fetch_snapshot(
    settings_json: string,
    profile_json: string,
    parts: SnapshotParts,
    get_token: GetToken,
  ): Promise<string>;
  fetch_history(
    settings_json: string,
    profile_json: string,
    request_json: string,
    get_token: GetToken,
  ): Promise<string>;
  list_projects(settings_json: string, get_token: GetToken): Promise<string>;
  project_info(settings_json: string, project_id: string, get_token: GetToken): Promise<string>;
  list_teams(settings_json: string, project_id: string, get_token: GetToken): Promise<string>;
  // Pass "null" for fields_json to fetch the project field list (one GET, only while an optional field is unset).
  fill_profile_fields(
    settings_json: string,
    profile_json: string,
    fields_json: string,
    get_token: GetToken,
  ): Promise<string>;
}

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

export interface StoredProfileRead {
  profile: Profile;
  overlay: ProjectOverlay | null;
}

// Delegated to the core so serde defaults and format upgrades stay in one place.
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

export function isSnapshot(v: unknown): v is Snapshot {
  return isObj(v) && arrays(v, ['items', 'dependencies', 'iterations', 'warnings']);
}

// Types come from the same build as the wasm bridge, so no runtime schema check is needed.
export function parseBridgeJson<T>(json: string, what: string): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    throw appError('unexpected', `Could not read the ${what}. Reload the page and try again.`);
  }
}
