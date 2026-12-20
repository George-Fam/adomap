import type { AppError } from './generated/AppError';
import type { AppSnapshot } from './generated/AppSnapshot';
import type { Detection } from './generated/Detection';
import type { HistoryRequest } from './generated/HistoryRequest';
import type { HistoryResult } from './generated/HistoryResult';
import type { Profile } from './generated/Profile';
import type { ProjectInfo } from './generated/ProjectInfo';
import type { ProjectOverlay } from './generated/ProjectOverlay';
import type { TeamInfo } from './generated/TeamInfo';
import type { Refreshed } from './generated/Refreshed';
import type { SettingsForm } from './generated/SettingsForm';

/**
 * What the page needs from its host, whatever the host is: the desktop app (`commands.ts`,
 * Tauri) or the web extension. Pure: no host import here, so the store and the views can be
 * bundled without one.
 *
 * Every method rejects with an `AppError` (or with anything `toAppError` can wrap).
 */
export interface Client {
  getState(): Promise<AppSnapshot>;
  /**
   * Fetches the active project. `codeSignIn` (desktop): the user asked to sign in to Entra ID with a
   * code, so a connection without a sign-in starts the device code sign-in (its steps in a `no_token`
   * error). Without it, such a connection rejects with `no_token` asking for the browser sign-in.
   */
  refresh(options?: { codeSignIn?: boolean }): Promise<Refreshed>;
  /**
   * History snapshots of the active project (pace charts): the items its profile, overlay and team
   * matched at each requested instant, with their values then. Read-only (WIQL `ASOF`,
   * `workitemsbatch` `asOf`). Past instants are cached by the host; instants in the future are
   * listed in `future`, not fetched.
   */
  history(request: HistoryRequest): Promise<HistoryResult>;
  saveSettings(form: SettingsForm): Promise<AppSnapshot>;
  /**
   * Learns the active project's GUID and process with one lookup while either is unknown, and
   * saves them. Optional: a host without it (the web extension, whose project is its own) is
   * served by `listProjects`.
   */
  learnProject?(): Promise<AppSnapshot>;
  detectProfile(): Promise<Detection>;
  /** Saves a process profile and, when given, the overlay of `projectId` (default: the active project). */
  saveProfile(profile: Profile, overlay?: ProjectOverlay | null, projectId?: string | null): Promise<AppSnapshot>;
  /** Deletes a saved profile that no project uses and that is no default. The host checks it. */
  deleteProfile(id: string): Promise<AppSnapshot>;
  listPresets(): Promise<Profile[]>;
  /** The projects of the collection, with the process template of each. */
  listProjects(): Promise<ProjectInfo[]>;
  /** The teams of a project, its default team marked. */
  listTeams(projectId: string): Promise<TeamInfo[]>;
  clearToken(): Promise<AppSnapshot>;
  /**
   * Entra ID: signs in in the system browser (the host opens it) and keeps the sign-in. Desktop
   * only. Resolves once the user signed in, or rejects (the browser could not be opened, the
   * sign-in failed or timed out); the code sign-in (`refresh` with `codeSignIn`) stays available.
   */
  entraSignIn?(): Promise<AppSnapshot>;
  openItem(id: number): Promise<null>;
  /** Shows this session's diagnose trace in the file manager. Desktop only. */
  revealTrace(): Promise<null>;
  /**
   * Saves `text` where the user chooses in the host's own "Save as" dialog, which suggests `name`
   * and filters by `mime` (`text/csv` or `application/json`). Resolves to the saved file's name, or
   * null when the user cancels. The page never gives a path. Optional: a host without it (the web
   * extension) lets the browser download a Blob.
   */
  saveTextFile?(name: string, mime: string, text: string): Promise<string | null>;
}

/** An `AppError`. */
export function appError(code: AppError['code'], message: string): AppError {
  return { code, message };
}

/** Whether `v` has the shape of an `AppError`: a code and a message, both strings. */
export function isAppError(v: unknown): v is AppError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as AppError).code === 'string' &&
    typeof (v as AppError).message === 'string'
  );
}

/**
 * The text of a failure that is not an `AppError`: its non-empty `message` if it has one (an `Error`, a
 * host error object; `String(message)` if that is not a string), else `String(e)`. Not redacted.
 */
export function errorText(e: unknown): string {
  const message = typeof e === 'object' && e !== null ? (e as { message?: unknown }).message : undefined;
  if (message === undefined || message === '') return String(e);
  return typeof message === 'string' ? message : String(message);
}

/** A structured `AppError` is kept; anything else is wrapped as `unexpected`, with `errorText`. */
export function toAppError(e: unknown): AppError {
  return isAppError(e) ? e : appError('unexpected', errorText(e));
}
