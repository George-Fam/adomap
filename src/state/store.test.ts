import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Client } from '../api/client';
import type { SettingsForm } from '../api/generated/SettingsForm';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY } from '../domain/settings';
import { createStore } from './store';

/** A fake host: every call is a mock the tests program. */
const api = {
  getState: vi.fn(),
  refresh: vi.fn(),
  saveSettings: vi.fn(),
  clearToken: vi.fn(),
  detectProfile: vi.fn(),
  saveProfile: vi.fn(),
  deleteProfile: vi.fn(),
  listPresets: vi.fn(),
  listProjects: vi.fn(),
  listTeams: vi.fn(),
  openItem: vi.fn(),
  revealTrace: vi.fn(),
  history: vi.fn(),
} satisfies Client;

const snap = (over: Partial<AppSnapshot> = {}): AppSnapshot => ({
  settings: null,
  has_token: false,
  profile: null,
  profile_source: null,
  profiles: [],
  data: null,
  fetched_at: null,
  warnings: [],
  ...over,
});

const EMPTY_ENTRY = {
  id: '',
  name: '',
  team: '',
  lane_teams: [],
  profile_id: null,
  process_template_id: '',
  overlay: EMPTY_OVERLAY,
};

describe('store', () => {
  beforeEach(() => vi.resetAllMocks());

  it('load stores the snapshot and toggles busy', async () => {
    vi.mocked(api.getState).mockResolvedValue(snap({ has_token: true }));
    const s = createStore(api);
    const seen: boolean[] = [];
    s.subscribe((st) => seen.push(st.busy));
    expect(await s.load()).toBe(true);
    expect(s.get().snapshot?.has_token).toBe(true);
    expect(seen).toEqual([true, false, false]);
  });

  it('keeps the AppError on failure and clears it on the next call', async () => {
    vi.mocked(api.getState).mockRejectedValueOnce({ code: 'no_token', message: 'no token' });
    vi.mocked(api.getState).mockResolvedValueOnce(snap());
    const s = createStore(api);
    expect(await s.load()).toBe(false);
    expect(s.get().error).toEqual({ code: 'no_token', message: 'no token' });
    expect(s.get().busy).toBe(false);
    expect(await s.load()).toBe(true);
    expect(s.get().error).toBeNull();
  });

  it('refresh asks for the code sign-in only from codeSignIn, and keeps the no_token message', async () => {
    vi.mocked(api.getState).mockResolvedValue(snap());
    const browser = {
      code: 'no_token',
      message: 'Sign in with Microsoft to continue: Settings → Sign in with Microsoft.',
    };
    const code = { code: 'no_token', message: 'Open https://login.example.test/device and enter the code ABCD1234.' };
    vi.mocked(api.refresh).mockRejectedValueOnce(browser).mockRejectedValueOnce(code);
    const s = createStore(api);
    await s.load();
    expect(await s.refresh()).toBe(false);
    expect(api.refresh).toHaveBeenLastCalledWith();
    expect(s.get().error).toEqual(browser);
    expect(await s.codeSignIn()).toBe(false);
    expect(api.refresh).toHaveBeenLastCalledWith({ codeSignIn: true });
    expect(s.get().error).toEqual(code);
  });

  it('refresh merges data and fetched_at into the snapshot', async () => {
    vi.mocked(api.getState).mockResolvedValue(snap());
    const data = { items: [], dependencies: [], iterations: [], warnings: ['w'] };
    vi.mocked(api.refresh).mockResolvedValue({ data, fetched_at: 42 });
    const s = createStore(api);
    await s.load();
    expect(await s.refresh()).toBe(true);
    expect(s.get().snapshot?.fetched_at).toBe(42);
    expect(s.get().snapshot?.data?.warnings).toEqual(['w']);
  });

  it('wraps non-structured rejections as unexpected', async () => {
    vi.mocked(api.detectProfile).mockRejectedValue(new Error('boom'));
    const s = createStore(api);
    expect(await s.detectProfile()).toBeUndefined();
    expect(s.get().error?.code).toBe('unexpected');
  });

  it('saveSettings replaces the snapshot', async () => {
    vi.mocked(api.saveSettings).mockResolvedValue(snap({ has_token: true }));
    const s = createStore(api);
    const form = { settings: DEFAULT_SETTINGS, token: 't' };
    expect(await s.saveSettings(form)).toBe(true);
    expect(api.saveSettings).toHaveBeenCalledWith(form);
    expect(s.get().snapshot?.has_token).toBe(true);
  });

  it('learnProject saves the GUID and process of a project typed in by name', async () => {
    const entry = { ...EMPTY_ENTRY, id: 'local-0000000000000001', name: 'Atlas' };
    const settings = { ...DEFAULT_SETTINGS, projects: [entry], active_project: entry.id };
    vi.mocked(api.getState).mockResolvedValue(snap({ settings }));
    vi.mocked(api.listProjects).mockResolvedValue([
      { id: 'GUID-A', name: 'atlas', process_template_id: 'T1', process_name: 'Agile' },
    ]);
    vi.mocked(api.saveSettings).mockImplementation((f: SettingsForm) =>
      Promise.resolve(snap({ settings: f.settings })),
    );
    const s = createStore(api);
    await s.load();
    await s.learnProject();
    const saved = vi.mocked(api.saveSettings).mock.calls[0]?.[0];
    expect(saved?.token).toBe('');
    expect(saved?.settings.active_project).toBe('guid-a');
    expect(saved?.settings.projects[0]).toMatchObject({ id: 'guid-a', process_template_id: 't1' });
    // Known now: no second lookup.
    await s.learnProject();
    expect(api.listProjects).toHaveBeenCalledTimes(1);
  });
});
