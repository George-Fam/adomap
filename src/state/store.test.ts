import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Client, StateOptions } from '../api/client';
import type { Profile } from '../api/generated/Profile';
import type { SettingsForm } from '../api/generated/SettingsForm';
import type { Snapshot } from '../api/generated/Snapshot';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY } from '../domain/settings';
import { createStore } from './store';

const api = {
  getState: vi.fn(),
  refresh: vi.fn(),
  saveSettings: vi.fn(),
  checkSettings: vi.fn(),
  clearToken: vi.fn(),
  detectProfile: vi.fn(),
  checkProcess: vi.fn(),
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

const data: Snapshot = {
  items: [],
  dependencies: [],
  iterations: [],
  warnings: [],
  calendar: null,
  teams: [],
  outside_dependencies: [],
  default_team: null,
  forecast_teams: [],
};

const EMPTY_ENTRY = {
  id: '',
  name: '',
  team: '',
  lane_teams: [],
  profile_id: null,
  process_template_id: '',
  overlay: EMPTY_OVERLAY,
  team_units: {},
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

  describe('the saved sign-in at start', () => {
    const pat = { ...DEFAULT_SETTINGS, connection: { ...DEFAULT_SETTINGS.connection, auth: 'pat' as const } };

    it('fast read: never waiting', async () => {
      vi.mocked(api.getState).mockResolvedValue(snap({ settings: pat, has_token: true }));
      const s = createStore(api);
      const seen: unknown[] = [];
      s.subscribe((st) => seen.push(st.keyring));
      await s.load();
      expect(new Set(seen)).toEqual(new Set([null]));
    });

    it('slow read: waiting without any data, then goes on by itself', async () => {
      let answer!: (s: AppSnapshot) => void;
      let options!: StateOptions;
      vi.mocked(api.getState).mockImplementation((o: StateOptions) => {
        options = o;
        return new Promise((done) => (answer = done));
      });
      const s = createStore(api);
      const loaded = s.load();
      options.onKeyring?.('waiting');
      expect(s.get()).toMatchObject({ keyring: 'waiting', snapshot: null });
      answer(snap({ settings: pat, has_token: true, data }));
      await loaded;
      expect(s.get()).toMatchObject({ keyring: null, busy: false, snapshot: { data } });
      options.onKeyring?.('waiting');
      expect(s.get().keyring).toBeNull();
    });

    it('denied read: unread until the user asks again', async () => {
      vi.mocked(api.getState).mockImplementationOnce((o: StateOptions) => {
        o.onKeyring?.('unread');
        return Promise.resolve(snap({ settings: pat }));
      });
      const s = createStore(api);
      await s.load();
      expect(api.getState).toHaveBeenLastCalledWith(expect.objectContaining({ ask: false }));
      expect(s.get()).toMatchObject({ keyring: 'unread', error: null });
      vi.mocked(api.getState).mockResolvedValue(snap({ settings: pat, has_token: true }));
      await s.load(true);
      expect(api.getState).toHaveBeenLastCalledWith(expect.objectContaining({ ask: true }));
      expect(s.get().keyring).toBeNull();
    });

    it('a sign-in without a saved token does not report an unread one', async () => {
      const connection = { ...pat.connection, auth: 'windows' as const };
      vi.mocked(api.getState).mockImplementation((o: StateOptions) => {
        o.onKeyring?.('unread');
        return Promise.resolve(snap({ settings: { ...pat, connection } }));
      });
      const s = createStore(api);
      await s.load();
      expect(s.get().keyring).toBeNull();
    });

    it('coming back to the window does not read it again while the data is there', async () => {
      vi.mocked(api.getState).mockResolvedValue(snap({ settings: pat, has_token: true, data }));
      const s = createStore(api);
      await s.load();
      vi.mocked(api.getState).mockClear();
      await s.recheck();
      expect(vi.mocked(api.getState).mock.calls).toEqual([[{ peek: true }]]);
    });

    it('a read denied during a refresh is reported the same way', async () => {
      vi.mocked(api.getState).mockResolvedValue(snap({ settings: pat, has_token: true }));
      vi.mocked(api.refresh).mockRejectedValue({ code: 'keyring', message: 'no' });
      const s = createStore(api);
      await s.load();
      expect(await s.refresh()).toBe(false);
      expect(s.get()).toMatchObject({ keyring: 'unread', error: null });
    });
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
    expect(api.refresh).toHaveBeenLastCalledWith({ codeSignIn: true, asked: true });
    expect(s.get().error).toEqual(code);
  });

  it('tells the host when the person asked for the refresh', async () => {
    vi.mocked(api.getState).mockResolvedValue(snap());
    vi.mocked(api.refresh).mockResolvedValue({ data, fetched_at: 1 });
    const s = createStore(api);
    await s.load();
    await s.refreshAsked();
    expect(api.refresh).toHaveBeenLastCalledWith({ asked: true });
    await s.refresh();
    expect(api.refresh).toHaveBeenLastCalledWith();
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

  it('checkSettings reports a refusal and saves nothing', async () => {
    const refusal = { code: 'invalid_input', message: 'refused' } as const;
    api.checkSettings.mockRejectedValueOnce(refusal).mockResolvedValueOnce(null);
    const s = createStore(api);
    const form: SettingsForm = { settings: DEFAULT_SETTINGS, token: '' };
    expect(await s.checkSettings(form)).toBe(false);
    expect(s.get()).toMatchObject({ error: refusal, busy: false, snapshot: null });
    expect(await s.checkSettings(form)).toBe(true);
    expect(s.get().error).toBeNull();
    expect(api.saveSettings).not.toHaveBeenCalled();
  });

  it('saveSettings replaces the snapshot', async () => {
    vi.mocked(api.saveSettings).mockResolvedValue(snap({ has_token: true }));
    const s = createStore(api);
    const form = { settings: DEFAULT_SETTINGS, token: 't' };
    expect(await s.saveSettings(form)).toBe(true);
    expect(api.saveSettings).toHaveBeenCalledWith(form);
    expect(s.get().snapshot?.has_token).toBe(true);
  });

  it('drops a refresh answered after the sign-in changed, and shows the host state', async () => {
    vi.mocked(api.getState)
      .mockResolvedValueOnce(snap({ has_token: true, data }))
      .mockResolvedValue(snap());
    vi.mocked(api.clearToken).mockResolvedValue(snap());
    const s = createStore(api);
    await s.load();
    let answer = (_: { data: typeof data; fetched_at: number }): void => {};
    vi.mocked(api.refresh).mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const refreshed = s.refresh();
    expect(await s.clearToken()).toBe(true);
    answer({ data, fetched_at: 42 });
    expect(await refreshed).toBe(false);
    expect(s.get().snapshot?.data).toBeNull();
  });

  it('recheck drops data the host no longer has, and keeps it otherwise', async () => {
    vi.mocked(api.getState)
      .mockResolvedValueOnce(snap({ data }))
      .mockResolvedValueOnce(snap({ data }))
      .mockResolvedValue(snap());
    const s = createStore(api);
    await s.load();
    await s.recheck();
    expect(s.get().snapshot?.data).toBe(data);
    await s.recheck();
    expect(s.get().snapshot?.data).toBeNull();
  });

  it('takes the host state when a request completed the Entra sign-in or a sign-in change failed', async () => {
    const settings = { ...DEFAULT_SETTINGS, connection: { ...DEFAULT_SETTINGS.connection, auth: 'entra' as const } };
    vi.mocked(api.getState)
      .mockResolvedValueOnce(snap({ settings, data }))
      .mockResolvedValueOnce(snap({ settings, has_token: true }))
      .mockResolvedValueOnce(snap({ settings, has_token: true, data }))
      .mockResolvedValue(snap({ settings }));
    vi.mocked(api.listTeams).mockResolvedValue([]);
    const s = createStore(api);
    await s.load();
    await s.listTeams('a');
    expect(s.get().snapshot).toMatchObject({ data: null, has_token: true });
    expect(s.get().signIns).toBe(1);
    await s.load();
    vi.mocked(api.clearToken).mockRejectedValue({ code: 'storage', message: 'cache' });
    expect(await s.clearToken()).toBe(false);
    expect(s.get().snapshot?.data).toBeNull();
    expect(s.get().error?.message).toBe('cache');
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
    await s.learnProject();
    expect(api.listProjects).toHaveBeenCalledTimes(1);
  });

  it('learnProcessName adds only the name, asks once, and is quiet on failure', async () => {
    const entry = { ...EMPTY_ENTRY, id: 'guid-a', name: 'Atlas', process_template_id: 't1' };
    const settings = { ...DEFAULT_SETTINGS, projects: [entry], active_project: entry.id };
    vi.mocked(api.getState).mockResolvedValue(snap({ settings, fetched_at: 5 }));
    const learnProject = vi.fn(() => Promise.reject<AppSnapshot>(new Error('offline')));
    const s = createStore({ ...api, learnProject });
    await s.load();
    await s.learnProcessName();
    expect(s.get().error).toBeNull();
    learnProject.mockResolvedValue(snap({ settings, process_name: 'Agile' }));
    await s.learnProcessName();
    await s.learnProcessName();
    expect(s.get().snapshot).toMatchObject({ process_name: 'Agile', fetched_at: 5 });
    expect(learnProject).toHaveBeenCalledTimes(2);
  });

  it('reads the state again after the project moved to another process', async () => {
    const at = (process_template_id: string, name: string) => {
      const entry = { ...EMPTY_ENTRY, id: 'guid-a', name: 'Atlas', process_template_id };
      const settings = { ...DEFAULT_SETTINGS, projects: [entry], active_project: entry.id };
      return snap({ settings, process_name: name, fetched_at: 5 });
    };
    vi.mocked(api.getState).mockResolvedValue(at('t1', ''));
    const s = createStore(api);
    await s.load();
    vi.mocked(api.getState).mockResolvedValue(at('t2', 'Scrum'));
    vi.mocked(api.refresh).mockResolvedValue({ data, fetched_at: 9, profile: null, notice: 'Moved.', moved: true });
    expect(await s.refresh()).toBe(true);
    expect(s.get()).toMatchObject({ notice: 'Moved.', snapshot: { ...at('t2', 'Scrum'), data, fetched_at: 9 } });

    // The message is about this project: it goes with it, and another one brings its own.
    const other = { ...EMPTY_ENTRY, id: 'guid-b', name: 'Beacon' };
    const settings = { ...DEFAULT_SETTINGS, projects: [other], active_project: other.id };
    const profile = { id: 'p' } as unknown as AppSnapshot['profile'];
    vi.mocked(api.saveSettings).mockResolvedValue(snap({ settings }));
    await s.saveSettings({ settings, token: '' });
    expect(s.get().notice).toBeNull();
    s.notify('About Beacon.');
    await s.saveSettings({ settings, token: '' });
    expect(s.get().notice).toBe('About Beacon.');
    const both = { ...settings, projects: [other, { ...EMPTY_ENTRY, id: 'guid-c', name: 'Cedar' }] };
    vi.mocked(api.saveSettings).mockResolvedValueOnce(snap({ settings: both }));
    await s.saveSettings({ settings: both, token: '' });
    vi.mocked(api.saveSettings).mockResolvedValue(
      snap({ settings: { ...both, active_project: 'guid-c' }, profile, has_token: true }),
    );
    vi.mocked(api.refresh).mockResolvedValue({ data, fetched_at: 9, profile: null, notice: 'Cedar moved.' });
    expect(await s.switchProject('guid-c')).toBe(true);
    expect(s.get().notice).toBe('Cedar moved.');

    vi.mocked(api.getState).mockResolvedValue(at('t1', ''));
    const quiet = createStore({ ...api, learnProject: () => Promise.resolve(at('t2', 'Scrum')) });
    await quiet.load();
    await quiet.learnProcessName();
    expect(quiet.get().snapshot).toEqual(at('t2', 'Scrum'));
    // Also when Azure DevOps gives no name.
    const unnamed = createStore({ ...api, learnProject: () => Promise.resolve(at('t2', '')) });
    await unnamed.load();
    await unnamed.learnProcessName();
    expect(unnamed.get().snapshot).toEqual(at('t2', ''));
  });

  it('reads the state again when the project moved and its items could not be loaded', async () => {
    const at = (process_template_id: string, fetched_at: number) => {
      const entry = { ...EMPTY_ENTRY, id: 'guid-a', name: 'Atlas', process_template_id };
      return snap({ settings: { ...DEFAULT_SETTINGS, projects: [entry], active_project: entry.id }, fetched_at });
    };
    vi.mocked(api.getState).mockResolvedValue(at('t1', 1));
    const s = createStore(api, { hostLearnsProjects: true });
    await s.load();
    vi.mocked(api.refresh).mockRejectedValue({ code: 'server', message: 'refused' });
    await s.refresh();
    // The same process: nothing is read but the state without the keyring.
    expect(vi.mocked(api.getState).mock.calls.slice(1)).toEqual([[{ peek: true }]]);
    vi.mocked(api.getState).mockResolvedValue(at('t2', 2));
    await s.refresh();
    expect(s.get()).toMatchObject({ snapshot: at('t2', 2), signIns: 0, error: { message: 'refused' } });
  });

  it('saveOverlay sends only the settings, and reads the state again when it is refused', async () => {
    const entry = { ...EMPTY_ENTRY, id: 'guid-a', name: 'Atlas' };
    const settings = { ...DEFAULT_SETTINGS, projects: [entry], active_project: entry.id };
    vi.mocked(api.getState).mockResolvedValue(snap({ settings }));
    const s = createStore(api);
    await s.load();
    const overlay = { ...EMPTY_OVERLAY, area_path: 'Atlas\\Team' };
    vi.mocked(api.saveSettings).mockRejectedValueOnce({ code: 'storage', message: 'changed' });
    vi.mocked(api.getState).mockResolvedValue(snap({ settings, fetched_at: 7 }));
    expect(await s.saveOverlay(overlay)).toBe(false);
    expect(s.get().error?.message).toBe('changed');
    expect(s.get().snapshot?.fetched_at).toBe(7);
    expect(vi.mocked(api.saveSettings).mock.calls.at(-1)?.[0].settings.projects).toEqual([{ ...entry, overlay }]);
    expect(api.saveProfile).not.toHaveBeenCalled();
  });

  it('saveProfile names the project and the process that the page shows', async () => {
    const entry = { ...EMPTY_ENTRY, id: 'guid-a', name: 'Atlas', process_template_id: 't1' };
    const at = (id: string) =>
      snap({ settings: { ...DEFAULT_SETTINGS, projects: [{ ...entry, id }], active_project: id } });
    const profile = { name: 'Agile' } as Profile;
    for (const [id, sent] of [
      ['guid-a', 'guid-a'],
      ['local-a', null],
    ] as const) {
      vi.mocked(api.getState).mockResolvedValue(at(id));
      vi.mocked(api.saveProfile).mockResolvedValue(at(id));
      const s = createStore(api);
      await s.load();
      expect(await s.saveProfile(profile, 'project')).toBe(true);
      expect(api.saveProfile).toHaveBeenLastCalledWith(profile, 'project', undefined, sent, 't1');
    }
  });
});
