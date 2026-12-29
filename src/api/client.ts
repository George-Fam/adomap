import type { AppError } from './generated/AppError';
import type { AppSnapshot } from './generated/AppSnapshot';
import type { Detection } from './generated/Detection';
import type { HistoryRequest } from './generated/HistoryRequest';
import type { HistoryResult } from './generated/HistoryResult';
import type { Profile } from './generated/Profile';
import type { ProjectInfo } from './generated/ProjectInfo';
import type { ProjectOverlay } from './generated/ProjectOverlay';
import type { TeamInfo } from './generated/TeamInfo';
import type { ReadMark } from './generated/ReadMark';
import type { Refreshed } from './generated/Refreshed';
import type { SaveScope } from './generated/SaveScope';
import type { SettingsForm } from './generated/SettingsForm';

export type LoadedMark = { canKeep: false } | { canKeep: true; mark: ReadMark | null };

// One copy per project and team, on this computer only and apart for each signed-in account.
export interface MarkStore {
  load(projectId: string, team: string): Promise<LoadedMark>;
  // `fetchedAt` names the data the mark was made from: the desktop app refuses a mark of other data.
  save(projectId: string, team: string, mark: ReadMark, fetchedAt: number | null): Promise<boolean>;
}

export interface StateOptions {
  // ask is set only when the person asked to try again: it lets the host read the keyring
  // again after a failed read.
  ask?: boolean;
  // The host does not read the keyring, so has_token in the answer means nothing.
  // The extension has no keyring and ignores it.
  peek?: boolean;
  onKeyring?: (state: 'waiting' | 'unread') => void;
}

export interface RefreshOptions {
  codeSignIn?: boolean;
  asked?: boolean;
}

// Host-neutral interface: keep free of host imports so the store and views bundle without one.
export interface Client {
  getState(options?: StateOptions): Promise<AppSnapshot>;
  // asked = the person selected Refresh, not the timer; the host may then read a refused
  // sign-in from the keyring again.
  refresh(options?: RefreshOptions): Promise<Refreshed>;
  // Read-only (WIQL ASOF and workitemsbatch asOf); past instants are cached by the host and future ones are returned in future, not fetched.
  history(request: HistoryRequest): Promise<HistoryResult>;
  saveSettings(form: SettingsForm): Promise<AppSnapshot>;
  // Runs the same host-side validation as saveSettings without saving, so the page can reject
  // invalid values before asking for confirmation without duplicating the rules; omitted by hosts
  // that have no such confirmation (the web extension).
  checkSettings?(form: SettingsForm): Promise<null>;
  learnProject?(): Promise<AppSnapshot>;
  detectProfile(): Promise<Detection>;
  // The same for a comparison with the saved profile: a few small requests, no query. Without notes and links in use.
  checkProcess(): Promise<Detection>;
  // The host decides which profile the scope means; the draft's own id is ignored. `processId`: the process that the page
  // knows; the host refuses the save if the project moved to another one.
  saveProfile(
    profile: Profile,
    scope: SaveScope,
    overlay?: ProjectOverlay | null,
    projectId?: string | null,
    processId?: string | null,
  ): Promise<AppSnapshot>;
  // Only a saved profile that no project uses and that is not a default can be deleted; the host enforces this.
  deleteProfile(id: string): Promise<AppSnapshot>;
  listPresets(): Promise<Profile[]>;
  listProjects(): Promise<ProjectInfo[]>;
  listTeams(projectId: string): Promise<TeamInfo[]>;
  clearToken(): Promise<AppSnapshot>;
  entraSignIn?(): Promise<AppSnapshot>;
  openItem(id: number): Promise<null>;
  revealTrace(): Promise<null>;
  // The host chooses the path via its Save dialog; the page never passes a path.
  saveTextFile?(name: string, mime: string, text: string): Promise<string | null>;
  // Same dialog, for a PDF the page made.
  savePdfFile?(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string | null>;
  // Omitted by a host that cannot keep the copy as safely as its cached data; the page then has no "What changed".
  marks?: MarkStore;
}

export function appError(code: AppError['code'], message: string): AppError {
  return { code, message };
}

export function isAppError(v: unknown): v is AppError {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as AppError).code === 'string' &&
    typeof (v as AppError).message === 'string'
  );
}

// Not redacted.
export function errorText(e: unknown): string {
  const message = typeof e === 'object' && e !== null ? (e as { message?: unknown }).message : undefined;
  if (message === undefined || message === '') return String(e);
  return typeof message === 'string' ? message : String(message);
}

export function toAppError(e: unknown): AppError {
  return isAppError(e) ? e : appError('unexpected', errorText(e));
}
