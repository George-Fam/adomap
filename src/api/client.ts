import type { AppError } from './generated/AppError';
import type { AppSnapshot } from './generated/AppSnapshot';
import type { Detection } from './generated/Detection';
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
  refresh(): Promise<Refreshed>;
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
  openItem(id: number): Promise<null>;
  /** Shows this session's diagnose trace in the file manager. Desktop only. */
  revealTrace(): Promise<null>;
}

/** A structured `AppError` is kept; anything else is wrapped as `unexpected`. */
export function toAppError(e: unknown): AppError {
  if (typeof e === 'object' && e !== null && 'code' in e && 'message' in e) return e as AppError;
  return { code: 'unexpected', message: String(e) };
}
