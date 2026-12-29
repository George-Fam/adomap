import { Channel, invoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core';
import { toAppError, type Client, type RefreshOptions, type StateOptions } from './client';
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

// Tauri rejects with a serialised AppError; any other rejection is wrapped as unexpected.
async function call<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    return await invoke<T>(cmd, args, options);
  } catch (e) {
    throw toAppError(e);
  }
}

export const tauriClient: Client = {
  async getState({ ask = false, peek = false, onKeyring }: StateOptions = {}) {
    const waiting = new Channel<null>(() => onKeyring?.('waiting'));
    const [snapshot, unread] = await call<[AppSnapshot, boolean]>('get_state', { ask, peek, waiting });
    if (unread) onKeyring?.('unread');
    return snapshot;
  },
  refresh: (options?: RefreshOptions) => call<Refreshed>('refresh', { ...options }),
  history: (request: HistoryRequest) => call<HistoryResult>('history', { request }),
  saveSettings: (form: SettingsForm) => call<AppSnapshot>('save_settings', { form }),
  checkSettings: (form: SettingsForm) => call<null>('save_settings', { form, checkOnly: true }),
  learnProject: () => call<AppSnapshot>('learn_project'),
  detectProfile: () => call<Detection>('detect_profile'),
  checkProcess: () => call<Detection>('detect_profile', { check: true }),
  saveProfile: (
    profile: Profile,
    scope: SaveScope,
    overlay: ProjectOverlay | null = null,
    projectId: string | null = null,
    processId: string | null = null,
  ) => call<AppSnapshot>('save_profile', { profile, scope, overlay, projectId, processId }),
  deleteProfile: (id: string) => call<AppSnapshot>('delete_profile', { id }),
  listPresets: () => call<Profile[]>('list_presets'),
  listProjects: () => call<ProjectInfo[]>('list_projects'),
  listTeams: (projectId: string) => call<TeamInfo[]>('list_teams', { projectId }),
  clearToken: () => call<AppSnapshot>('clear_token'),
  entraSignIn: () => call<AppSnapshot>('entra_sign_in'),
  openItem: (id: number) => call<null>('open_item', { id }),
  revealTrace: () => call<null>('reveal_trace'),
  saveTextFile: (name: string, mime: string, text: string) =>
    call<string | null>('save_text_file', { name, mime, text }),
  // The body is the file itself; the name goes in a header, which takes plain ASCII only (see exportFileName).
  savePdfFile: (name, bytes) =>
    call<string | null>('save_pdf_file', bytes, { headers: { 'x-adomap-file-name': name } }),
  marks: {
    load: (projectId, team) =>
      call<ReadMark | null>('read_mark', { projectId, team }).then(
        (mark) => ({ canKeep: true, mark }),
        () => ({ canKeep: false }),
      ),
    save: (projectId, team, mark, fetchedAt) =>
      call<null>('save_mark', { projectId, team, fetchedAt, mark }).then(
        () => true,
        () => false,
      ),
  },
};
