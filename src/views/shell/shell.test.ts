import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Client } from '../../api/client';
import type { AppError } from '../../api/generated/AppError';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import { DEFAULT_SETTINGS, projectEntry } from '../../domain/settings';
import { createStore } from '../../state/store';
import { openProfile, openSettings } from '../app/openDialogs';
import { autoRefresh, settingsDialog, start } from './shell';

vi.mock('../app/openDialogs', () => ({
  DIALOG_PARTS: [],
  openProfile: vi.fn(),
  openProjects: vi.fn(),
  openSettings: vi.fn(),
}));
vi.mock('../app/dialogs', () => ({ isDialogOpen: () => false }));

const settings = {
  ...DEFAULT_SETTINGS,
  connection: { ...DEFAULT_SETTINGS.connection, auth: 'windows' as const },
  projects: [projectEntry('a', 'Synthetic')],
  active_project: 'a',
};
const profile = { id: 'p', name: 'Synthetic' } as Profile;
const snap = (over: Partial<AppSnapshot> = {}): AppSnapshot => ({
  settings,
  has_token: false,
  profile,
  profile_source: 'pinned',
  profiles: [],
  data: null,
  fetched_at: null,
  warnings: [],
  ...over,
});
const failure = (code: AppError['code']): AppError => ({ code, message: 'synthetic failure' });

const MS = 1000;
const api = { getState: vi.fn(), saveSettings: vi.fn(), clearToken: vi.fn(), refresh: vi.fn() };
const newStore = () => createStore(api as unknown as Client);

describe('signing in with the computer account', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers();
    vi.stubGlobal('navigator', { platform: 'Win32' });
    api.refresh.mockRejectedValue(failure('network'));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('opens the profile setup after the first Save, and refreshes nothing without a profile', async () => {
    api.getState.mockResolvedValue(snap({ settings: null, profile: null }));
    api.saveSettings.mockResolvedValue(snap({ profile: null }));
    const store = newStore();
    await start({ store, mode: 'desktop' });
    await store.saveSettings({ settings, token: '' });
    vi.mocked(openSettings).mock.calls[0]?.[1].onSaved(false);
    expect(openProfile).toHaveBeenCalledTimes(1);
    const stop = autoRefresh(store, MS);
    await vi.advanceTimersByTimeAsync(3 * MS);
    stop();
    expect(api.refresh).not.toHaveBeenCalled();
  });

  it('refreshes at the start, after a team change and at each interval', async () => {
    api.getState.mockResolvedValue(snap());
    api.saveSettings.mockResolvedValue(snap());
    const store = newStore();
    await start({ store, mode: 'desktop' });
    expect(api.refresh).toHaveBeenCalledTimes(1);
    await store.switchTeam('Team B');
    expect(api.refresh).toHaveBeenCalledTimes(2);
    const stop = autoRefresh(store, MS);
    await vi.advanceTimersByTimeAsync(2 * MS);
    stop();
    expect(api.refresh).toHaveBeenCalledTimes(4);
  });

  it('a refused sign-in stops the interval until a refresh works, and opens no dialog', async () => {
    api.getState.mockResolvedValue(snap());
    api.refresh.mockRejectedValue(failure('auth'));
    const store = newStore();
    await start({ store, mode: 'desktop' });
    const stop = autoRefresh(store, MS);
    await vi.advanceTimersByTimeAsync(5 * MS);
    expect(api.refresh).toHaveBeenCalledTimes(1);
    api.refresh.mockResolvedValue({ data: null, fetched_at: 1 });
    await store.refreshAsked();
    await vi.advanceTimersByTimeAsync(MS);
    stop();
    expect(api.refresh).toHaveBeenCalledTimes(3);
    expect(openProfile).not.toHaveBeenCalled();
    expect(openSettings).not.toHaveBeenCalled();
  });
});

describe('Save in Settings', () => {
  const pat = { ...settings, connection: { ...settings.connection, auth: 'pat' as const } };

  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('navigator', { platform: 'Win32' });
    api.refresh.mockRejectedValue(failure('network'));
  });
  afterEach(() => vi.unstubAllGlobals());

  async function opened(before: AppSnapshot) {
    api.getState.mockResolvedValue(before);
    const store = newStore();
    await store.load();
    settingsDialog({ store, mode: 'desktop' }, { required: false });
    const saved = async (after: AppSnapshot, token = ''): Promise<void> => {
      api.saveSettings.mockResolvedValue(after);
      await store.saveSettings({ settings: after.settings ?? settings, token });
      vi.mocked(openSettings).mock.calls[0]?.[1].onSaved(token !== '');
    };
    return { store, saved };
  }

  it('refreshes after a change of the sign-in method or a new token', async () => {
    await (await opened(snap({ settings: pat, has_token: true }))).saved(snap());
    expect(api.refresh).toHaveBeenCalledTimes(1);
    vi.mocked(openSettings).mockClear();
    const same = snap({ settings: pat, has_token: true });
    await (await opened(same)).saved(same, 'synthetic');
    expect(api.refresh).toHaveBeenCalledTimes(2);
  });

  it('opens the profile setup when there is no profile yet', async () => {
    await (await opened(snap({ settings: pat, profile: null }))).saved(snap({ profile: null }));
    expect(openProfile).toHaveBeenCalledTimes(1);
    expect(api.refresh).not.toHaveBeenCalled();
  });

  it('starts nothing when only the theme changed, also when the project was learnt meanwhile', async () => {
    const learnt = { ...settings, projects: [projectEntry('guid', 'Synthetic')], active_project: 'guid' };
    await (await opened(snap())).saved(snap({ settings: { ...learnt, theme: 'dark' } }));
    expect(api.refresh).not.toHaveBeenCalled();
    expect(openProfile).not.toHaveBeenCalled();
  });

  it('starts nothing after Forget token, also with the computer account', async () => {
    const { store, saved } = await opened(snap({ has_token: true }));
    api.clearToken.mockResolvedValue(snap());
    await store.clearToken();
    expect(api.refresh).not.toHaveBeenCalled();
    await saved(snap());
    expect(api.refresh).not.toHaveBeenCalled();
  });
});
