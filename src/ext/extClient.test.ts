import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppError } from '../api/generated/AppError';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { HistoryRequest } from '../api/generated/HistoryRequest';
import type { Profile } from '../api/generated/Profile';
import type { ProjectEntry } from '../api/generated/ProjectEntry';
import type { Settings } from '../api/generated/Settings';
import { EMPTY_OVERLAY } from '../domain/settings';
import { createStore } from '../state/store';
import type { WasmBridge } from './bridge';
import { createExtClient, THEME_KEY, type ExtClient } from './extClient';
import {
  LEGACY_COLLECTION,
  profileDocumentId,
  PROFILES_COLLECTION,
  PROJECTS_COLLECTION,
  SETTINGS_COLLECTION,
  SETTINGS_DOC_ID,
} from './profileStore';
import { SERVICE } from './sdk';
import { memoryCacheStorage } from './snapshotCache';
import { fakeBridge, fakeSdk, HOST, memoryStorage, profile, PROJECT_ID, TOKEN } from './testing';

const NOW_MS = 1_800_000_000_000;
const DOC_KEY = `${PROFILES_COLLECTION}/mine`;
const PROJECT_KEY = `${PROJECTS_COLLECTION}/${PROJECT_ID}`;

function setup(services: Record<string, unknown> = {}, bridgeOverride: Partial<WasmBridge> = {}) {
  const fake = fakeSdk({ services });
  const { bridge, seen } = fakeBridge();
  const storage = memoryStorage();
  const client = createExtClient({
    sdk: fake.sdk,
    bridge: { ...bridge, ...bridgeOverride },
    host: HOST,
    themeStorage: storage,
    now: () => NOW_MS,
    pageProtocol: 'https:',
  });
  return { ...fake, bridge, seen, storage, client };
}

const nameOf = (json: string | undefined) => (JSON.parse(json ?? '{}') as { name?: string }).name;

afterEach(() => vi.restoreAllMocks());

describe('extClient profile storage', () => {
  it('stores the profile, the defaults and the project in collection-scope documents, with who saved them and when', async () => {
    const { client, data } = setup();
    expect((await client.getState()).profile).toBeNull();

    const snap = await client.saveProfile(profile('Mine'), 'process');
    expect(snap.profile?.name).toBe('Mine');
    expect([...data.docs.keys()].sort()).toEqual(
      [DOC_KEY, PROJECT_KEY, `${SETTINGS_COLLECTION}/${SETTINGS_DOC_ID}`].sort(),
    );
    const doc = data.docs.get(DOC_KEY)!;
    expect(doc.id).toBe('mine');
    expect(snap.profile_source).toBe('pinned');
    expect(snap.settings?.default_profile_id).toBe('mine');
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ profile_id: 'mine', saved_by: 'Test User' });
    expect(snap.profiles).toEqual([
      {
        id: 'mine',
        name: 'Mine',
        process_template_id: '',
        projects: [PROJECT_ID],
        current: { profile: snap.profile, saved_by: 'Test User', saved_at: NOW_MS / 1000 },
      },
    ]);
    expect(doc.saved_by).toBe('Test User');
    expect(doc.saved_at).toBe(NOW_MS / 1000);
    expect(client.profileMeta()).toEqual({ saved_by: 'Test User', saved_at: NOW_MS / 1000 });
    expect(snap.settings?.connection).toMatchObject({
      server_url: 'https://tfs.example.com/tfs',
      collection: 'Default Collection',
      allow_http: false,
    });
    expect(snap.settings?.projects.map((p) => [p.id, p.name])).toEqual([[PROJECT_ID, 'Demo Project']]);
    expect(doc.format).toBe(2);

    await client.saveProfile({ ...snap.profile!, name: 'Mine again' }, 'process');
    expect(data.docs.get(DOC_KEY)!.__etag).toBe(2);
  });

  it('checks the profile with the core rule before writing, and writes nothing if it is refused', async () => {
    const refused = JSON.stringify({ code: 'invalid_input', message: 'A profile needs at least one level.' });
    const { client, data, seen } = setup(
      {},
      {
        validate_profile: () => {
          throw refused;
        },
      },
    );
    await client.getState();
    await expect(client.saveProfile(profile('Empty'), 'process')).rejects.toEqual(JSON.parse(refused));
    expect([...data.docs.keys()].filter((k) => k.startsWith(PROFILES_COLLECTION))).toEqual([]);
    expect(seen.validated).toEqual([]);

    const ok = setup();
    await ok.client.saveProfile(profile('Mine'), 'process');
    expect(ok.seen.validated.map(nameOf)).toEqual(['Mine']);
  });

  it('on a newer save by someone else, tells the user, reads that version, and lets them overwrite', async () => {
    const { client, data, seen } = setup();
    await client.getState();
    await client.saveProfile(profile('Mine'), 'process');
    const theirs = data.docs.get(DOC_KEY)!;
    data.docs.set(DOC_KEY, { ...theirs, profile: profile('Theirs'), saved_by: 'Other User', __etag: 7 });

    const store = createStore(client);
    await store.load();
    data.docs.set(DOC_KEY, {
      ...data.docs.get(DOC_KEY)!,
      profile: profile('Newer'),
      saved_by: 'Third User',
      __etag: 9,
    });

    const stale = { ...profile('Stale edit'), id: 'mine' };
    expect(await store.saveProfile(stale, 'process')).toBe(false);
    expect(store.get().error).toMatchObject({ code: 'storage' });
    expect(store.get().error!.message).toContain('Third User');
    expect(store.get().error!.message).toContain('Save again to overwrite their version');
    expect(nameOf(JSON.stringify(data.docs.get(DOC_KEY)!.profile))).toBe('Newer');
    expect(client.profileMeta()?.saved_by).toBe('Third User');

    expect(store.get().snapshot!.profile!.name).toBe('Newer');
    await store.refresh();
    expect(nameOf(seen.profiles.at(-1))).toBe('Newer');

    expect(await store.saveProfile(stale, 'process')).toBe(true);
    expect(nameOf(JSON.stringify(data.docs.get(DOC_KEY)!.profile))).toBe('Stale edit');
    expect(data.docs.get(DOC_KEY)!.previous).toMatchObject({ profile: { name: 'Newer' }, saved_by: 'Third User' });
  });

  it('still refuses a stale save after deleting another profile', async () => {
    const { client, data } = setup();
    await client.getState();
    await client.saveProfile(profile('Mine'), 'process');
    const spare = { ...profile('Spare'), id: 'spare' };
    data.docs.set(`${PROFILES_COLLECTION}/spare`, { id: 'spare', format: 2, profile: spare, __etag: 1 });
    const store = createStore(client);
    await store.load();
    const theirs = data.docs.get(DOC_KEY)!;
    data.docs.set(DOC_KEY, { ...theirs, profile: profile('Theirs'), saved_by: 'Other User', __etag: 5 });

    await client.deleteProfile('spare');
    expect(data.docs.has(`${PROFILES_COLLECTION}/spare`)).toBe(false);
    await expect(client.saveProfile({ ...profile('Stale edit'), id: 'mine' }, 'process')).rejects.toMatchObject({
      code: 'storage',
    });
    expect(nameOf(JSON.stringify(data.docs.get(DOC_KEY)!.profile))).toBe('Theirs');
  });

  it('saves under a new id when the profile was deleted after the page read it', async () => {
    const { client, data } = setup();
    await client.getState();
    await client.saveProfile(profile('Mine'), 'process');
    data.docs.delete(DOC_KEY);

    const snap = await client.saveProfile(profile('Mine'), 'process');
    expect(snap.profile).toMatchObject({ id: 'mine-2', name: 'Mine' });
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ profile_id: 'mine-2' });
    expect(data.docs.has(DOC_KEY)).toBe(false);
  });

  it('gives a profile pinned before the process was known that process, and makes it its default', async () => {
    const { client, data, sdk, bridge } = setup();
    await client.getState();
    await client.saveProfile(profile('Mine'), 'process');
    const later = createExtClient({ sdk, bridge, host: HOST, themeStorage: null, projectProcess: async () => 't9' });
    const before = structuredClone([...data.docs]);
    const snap = await later.getState();
    expect([snap.profile?.id, snap.profile?.process_template_id]).toEqual(['mine', 't9']);
    expect(snap.settings?.process_defaults).toEqual({ t9: 'mine' });
    expect([...data.docs].filter(([k]) => k !== PROJECT_KEY)).toEqual(before.filter(([k]) => k !== PROJECT_KEY));
    await later.saveProfile(snap.profile!, 'process');
    expect(data.docs.get(`${SETTINGS_COLLECTION}/${SETTINGS_DOC_ID}`)).toMatchObject({
      process_defaults: { t9: 'mine' },
    });
    expect(data.docs.get(DOC_KEY)).toMatchObject({ profile: { process_template_id: 't9' } });
  });
});

describe('extClient shared defaults and profiles', () => {
  const SETTINGS_KEY = `${SETTINGS_COLLECTION}/${SETTINGS_DOC_ID}`;

  function seedShared(data: ReturnType<typeof setup>['data']) {
    const shared = { ...profile('Shared'), id: 'shared', process_template_id: 't1' };
    data.docs.set(`${PROFILES_COLLECTION}/shared`, { id: 'shared', format: 2, profile: shared, __etag: 1 });
    data.docs.set(SETTINGS_KEY, {
      id: SETTINGS_DOC_ID,
      format: 1,
      default_profile_id: 'shared',
      process_defaults: { t1: 'shared' },
      __etag: 1,
    });
  }

  it('changes only the defaults the user changed: a theme change from an older snapshot keeps them', async () => {
    const { client, data } = setup();
    seedShared(data);
    data.failing.add('list');
    const snap = await client.getState();
    expect(snap.settings?.default_profile_id).toBeNull();
    data.failing.clear();
    await expect(client.refresh()).rejects.toMatchObject({ code: 'storage' });

    await client.saveSettings({ settings: { ...snap.settings!, theme: 'dark' }, token: '' });
    expect(data.docs.get(SETTINGS_KEY)).toMatchObject({
      default_profile_id: 'shared',
      process_defaults: { t1: 'shared' },
      __etag: 1,
    });
  });

  it('keeps the process of a shared profile saved over with a draft that names none', async () => {
    const { client, data } = setup();
    seedShared(data);
    await client.getState();
    await client.saveProfile({ ...profile('Detected'), id: 'shared' }, 'process');
    const doc = data.docs.get(`${PROFILES_COLLECTION}/shared`)!;
    expect((doc.profile as { name: string; process_template_id: string }).process_template_id).toBe('t1');
    expect(nameOf(JSON.stringify(doc.profile))).toBe('Detected');
  });

  it("saves a team's unit with the project, beside one saved meanwhile, without asking for data again", async () => {
    const { client, data, seen } = setup();
    await client.getState();
    await client.saveProfile(profile('Mine'), 'process');
    const store = createStore(client);
    await store.load();
    await store.refresh();
    const asked = seen.profiles.length;
    const doc = data.docs.get(PROJECT_KEY)!;
    data.docs.set(PROJECT_KEY, { ...doc, team_units: { Beta: 'points' }, __etag: doc.__etag + 1 });

    expect(await store.saveTeamUnit('Alpha', 'count')).toBe(true);
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({
      profile_id: 'mine',
      team_units: { Beta: 'points', Alpha: 'count' },
    });
    expect(store.get().snapshot?.settings?.projects[0]?.team_units).toEqual({ Beta: 'points', Alpha: 'count' });
    expect(store.get().snapshot?.data).not.toBeNull();
    expect(seen.profiles.length).toBe(asked);

    expect(await store.saveTeamUnit('alpha', null)).toBe(true);
    expect(data.docs.get(PROJECT_KEY)?.team_units).toEqual({ Beta: 'points' });
  });

  it('uses a legacy profile as it is until a save moves it, onto an identical shared profile', async () => {
    const { client, data } = setup();
    const legacyKey = `${LEGACY_COLLECTION}/${profileDocumentId(PROJECT_ID)}`;
    const overlay = { ...EMPTY_OVERLAY, wiql_filter: '[x] = 1' };
    data.docs.set(legacyKey, { id: profileDocumentId(PROJECT_ID), profile: profile('Legacy'), overlay, __etag: 1 });
    const moved = { ...profile('Legacy'), id: 'legacy' };
    data.docs.set(`${PROFILES_COLLECTION}/legacy`, { id: 'legacy', format: 2, profile: moved, __etag: 1 });
    const before = structuredClone([...data.docs]);

    const loaded = await client.getState();
    expect([loaded.profile?.id, loaded.profile?.name, loaded.profile_source]).toEqual(['', 'Legacy', 'pinned']);
    expect(loaded.settings?.projects[0]?.overlay).toEqual(overlay);
    expect([...data.docs]).toEqual(before);

    const saved = await client.saveProfile(loaded.profile!, 'project');
    expect(saved.profile?.id).toBe('legacy');
    expect([...data.docs.keys()].filter((k) => k.startsWith(`${PROFILES_COLLECTION}/`))).toEqual([
      `${PROFILES_COLLECTION}/legacy`,
    ]);
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ profile_id: 'legacy', overlay });
    expect(data.docs.get(legacyKey)).toEqual(before.find(([k]) => k === legacyKey)?.[1]);
  });
});

describe('extClient save scopes', () => {
  const SETTINGS_KEY = `${SETTINGS_COLLECTION}/${SETTINGS_DOC_ID}`;
  const OTHER = '00000000-0000-4000-8000-000000000002';

  function two() {
    const { sdk, data } = fakeSdk();
    const open = (projectId: string, userName: string, process = 't1') =>
      createExtClient({
        sdk,
        bridge: fakeBridge().bridge,
        host: { ...HOST, projectId, projectName: projectId.slice(-1), userName },
        themeStorage: null,
        projectProcess: async () => process,
      });
    const names = () =>
      Object.fromEntries(
        [...data.docs]
          .filter(([k]) => k.startsWith(`${PROFILES_COLLECTION}/`))
          .map(([, d]) => [d.id, (d.profile as Profile).name]),
      );
    return { sdk, data, open, names };
  }

  it('gives one project a copy and leaves the profile, the defaults and the other project as they are', async () => {
    const { data, open, names } = two();
    const a = open(PROJECT_ID, 'Test User');
    await a.saveProfile(profile('Agile'), 'process');
    expect(data.docs.get(SETTINGS_KEY)).toMatchObject({ default_profile_id: null, process_defaults: { t1: 'agile' } });
    const b = open(OTHER, 'Other User');
    expect(await b.getState()).toMatchObject({
      profile_source: 'process_default',
      profile_role: 'process',
      process_projects: [PROJECT_ID, OTHER],
    });
    const before = structuredClone([data.docs.get(`${PROFILES_COLLECTION}/agile`), data.docs.get(SETTINGS_KEY)]);
    expect(await b.saveProfile(profile('Mine'), 'project')).toMatchObject({
      profile: { id: 'mine', process_template_id: 't1' },
      profile_role: 'own',
      process_projects: [PROJECT_ID],
    });
    await b.saveProfile(profile('Mine again'), 'project');
    expect(names()).toEqual({ agile: 'Agile', mine: 'Mine again' });
    expect([data.docs.get(`${PROFILES_COLLECTION}/agile`), data.docs.get(SETTINGS_KEY)]).toEqual(before);
    expect((await a.getState()).profile?.id).toBe('agile');
  });

  it('refuses the second of two first profiles for a process, and saving again replaces the first', async () => {
    const { data, open, names } = two();
    const [a, b] = [open(PROJECT_ID, 'Test User'), open(OTHER, 'Other User')];
    await a.getState();
    await b.getState();
    await a.saveProfile(profile('First'), 'process');
    await expect(b.saveProfile(profile('Second'), 'process')).rejects.toMatchObject({
      code: 'storage',
      message: expect.stringContaining('Test User changed the profile of this process') as string,
    });
    expect(names()).toEqual({ first: 'First' });
    expect(data.docs.get(SETTINGS_KEY)).toMatchObject({ process_defaults: { t1: 'first' } });
    await b.saveProfile(profile('Second'), 'process');
    expect(names()).toEqual({ first: 'Second' });
  });

  it('refuses a save for the process before a move that another page found', async () => {
    const { sdk, data, open, names } = two();
    let process = 't1';
    const page = createStore(
      createExtClient({
        sdk,
        bridge: fakeBridge().bridge,
        host: { ...HOST, projectName: 'Atlas' },
        themeStorage: null,
        projectProcess: async () => process,
      }),
    );
    await page.load();
    await page.saveProfile(profile('Agile'), 'process');
    process = 't2';
    await open(PROJECT_ID, 'Other User', 't2').getState();
    const before = structuredClone([...data.docs]);
    expect(await page.saveProfile(profile('Old draft'), 'process')).toBe(false);
    expect(page.get().error?.moved).toBe('Atlas moved to another process in Azure DevOps.');
    expect([...data.docs]).toEqual(before);
    expect(page.get().snapshot?.settings?.projects[0]?.process_template_id).toBe('t2');
    expect(await page.saveProfile(profile('Scrum'), 'process')).toBe(true);
    expect(names()).toEqual({ agile: 'Agile', scrum: 'Scrum' });
    expect(data.docs.get(SETTINGS_KEY)).toMatchObject({ process_defaults: { t1: 'agile', t2: 'scrum' } });

    // Its own profile names the new process after a review only.
    const own = open(PROJECT_ID, 'Test User', 't3');
    const saved = (await own.saveProfile({ ...profile('Mine'), process_template_id: 't3' }, 'project')).profile!;
    const later = open(PROJECT_ID, 'Test User', 't4');
    await later.saveProfile({ ...saved, name: 'Edited' }, 'project');
    expect(data.docs.get(DOC_KEY)).toMatchObject({ profile: { name: 'Edited', process_template_id: 't3' } });
    await later.saveProfile({ ...saved, process_template_id: 't4' }, 'project');
    expect(data.docs.get(DOC_KEY)).toMatchObject({ profile: { process_template_id: 't4' } });
    // While the process of the project is not known, the profile keeps its own.
    data.docs.set(PROJECT_KEY, { ...data.docs.get(PROJECT_KEY)!, process_template_id: '' });
    await open(PROJECT_ID, 'Test User', '').saveProfile({ ...saved, process_template_id: '' }, 'project');
    expect(data.docs.get(DOC_KEY)).toMatchObject({ profile: { process_template_id: 't4' } });
  });

  it('refuses the second of two copies for the same project', async () => {
    const { data, open, names } = two();
    const [a, b] = [open(PROJECT_ID, 'Test User'), open(PROJECT_ID, 'Other User')];
    await a.saveProfile(profile('Agile'), 'process');
    await b.getState();
    await a.saveProfile(profile('Copy A'), 'project');
    await expect(b.saveProfile(profile('Copy B'), 'project')).rejects.toMatchObject({ code: 'storage' });
    expect(names()).toMatchObject({ agile: 'Agile', 'copy-a': 'Copy A' });
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ profile_id: 'copy-a' });
  });

  it.each(['answers', 'gives no answer'])(
    'gives the profile back when another project pins it during the save and the server %s',
    async (answer) => {
      const { data, open } = two();
      const a = open(PROJECT_ID, 'Test User');
      await a.saveProfile(profile('Own'), 'project');
      const real = data.service.getExtensionDataManager;
      let first = true;
      data.service.getExtensionDataManager = async (id, token) => {
        const manager = await real(id, token);
        const updateDocument: typeof manager.updateDocument = async (collection, doc) => {
          if (!first || collection !== PROFILES_COLLECTION) return manager.updateDocument(collection, doc);
          first = false;
          data.docs.set(`${PROJECTS_COLLECTION}/${OTHER}`, { id: OTHER, profile_id: 'own', __etag: 1 });
          const saved = await manager.updateDocument(collection, doc);
          if (answer !== 'answers') throw { status: 504, message: 'Synthetic lost answer' };
          return saved;
        };
        return { ...manager, updateDocument };
      };
      expect((await a.saveProfile(profile('Changed'), 'project')).profile?.id).toBe('changed');
      expect(data.docs.get(`${PROFILES_COLLECTION}/own`)).toMatchObject({ profile: { name: 'Own' } });
      expect(data.docs.get(`${PROFILES_COLLECTION}/changed`)).toMatchObject({
        previous: { profile: { id: 'changed', name: 'Own' }, saved_by: 'Test User' },
      });
    },
  );

  it('refuses a pin when someone pinned the project meanwhile, also with another change before it', async () => {
    const { data, open } = two();
    const a = open(PROJECT_ID, 'Test User');
    await a.saveProfile(profile('Agile'), 'process');
    data.docs.set(`${PROFILES_COLLECTION}/theirs`, { id: 'theirs', format: 2, profile: profile('Theirs'), __etag: 1 });
    const settings = (await a.getState()).settings!;
    const doc = data.docs.get(PROJECT_KEY)!;
    data.docs.set(PROJECT_KEY, { ...doc, profile_id: 'theirs', saved_by: 'Other User', __etag: 9 });
    const projects = settings.projects.map((p) => ({
      ...p,
      profile_id: 'agile',
      team_units: { Alpha: 'count' as const },
    }));
    await expect(a.saveSettings({ settings: { ...settings, projects }, token: '' })).rejects.toMatchObject({
      message: expect.stringContaining('changed the profile of this project') as string,
    });
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ profile_id: 'theirs', team_units: { Alpha: 'count' } });
  });

  describe('a new project on a process with a choice', () => {
    const NEW = '00000000-0000-4000-8000-00000000000c';
    const NEW_KEY = `${PROJECTS_COLLECTION}/${NEW}`;
    const entryOf = (snap: AppSnapshot) => snap.settings!.projects[0]!;

    // The process has a profile, and the first project its own.
    async function choice() {
      const world = two();
      const a = world.open(PROJECT_ID, 'Test User');
      await a.saveProfile(profile('Agile'), 'process');
      await world.open(OTHER, 'Test User').getState();
      await a.saveProfile(profile('Mine'), 'project');
      const change = (snap: AppSnapshot, over: Partial<ProjectEntry>) => ({
        settings: { ...snap.settings!, projects: [{ ...entryOf(snap), ...over }] },
        token: '',
      });
      return { ...world, a, change };
    }
    const answer = { ask_profile: undefined };

    it('is asked, and no project from before', async () => {
      const { data, open, a, change } = await choice();
      const b = open(NEW, 'Other User');
      const snap = await b.getState();
      expect(entryOf(snap).ask_profile).toBe(true);
      expect(data.docs.get(NEW_KEY)).toMatchObject({ ask_profile: true });
      for (const old of [a, open(OTHER, 'Test User')])
        expect(entryOf(await old.getState())).not.toHaveProperty('ask_profile');
      // Still open: a filter, a unit and a profile for the whole process are no answer.
      const overlay = { ...entryOf(snap).overlay, area_path: 'Atlas' };
      await b.saveSettings(change(snap, { overlay, team_units: { Alpha: 'count' } }));
      expect(entryOf(await b.saveProfile(profile('Agile 2'), 'process')).ask_profile).toBe(true);
      const after = await b.saveSettings(change(await b.getState(), answer));
      expect(entryOf(after)).toMatchObject({ profile_id: null, overlay });
      expect(data.docs.get(NEW_KEY)).not.toHaveProperty('ask_profile');
    });

    it('is not asked when all others use the profile of the process', async () => {
      const { open } = two();
      const a = open(PROJECT_ID, 'Test User');
      await a.saveProfile(profile('Agile'), 'process');
      const b = open(NEW, 'Other User');
      expect(entryOf(await b.getState())).not.toHaveProperty('ask_profile');
      // It gets a choice later, but it is not new any more.
      await a.saveProfile(profile('Mine'), 'project');
      expect(entryOf(await open(NEW, 'Other User').getState())).not.toHaveProperty('ask_profile');
    });

    it.each([
      ['a readable', { ...profile('Old'), id: undefined }],
      ['an unreadable', { format: 99 }],
    ])('is not new with %s profile from before shared profiles', async (_, old) => {
      const { data, open } = await choice();
      const id = profileDocumentId(NEW);
      data.docs.set(`${LEGACY_COLLECTION}/${id}`, { id, profile: old, __etag: 1 });
      for (const name of ['One', 'Two'])
        expect(entryOf(await open(NEW, name).getState())).not.toHaveProperty('ask_profile');
      expect(data.docs.get(NEW_KEY) ?? {}).not.toHaveProperty('ask_profile');
    });

    it('is no longer asked after a move to a process without a choice', async () => {
      const { open } = await choice();
      expect(entryOf(await open(NEW, 'One').getState()).ask_profile).toBe(true);
      expect(entryOf(await open(NEW, 'One', 't2').getState())).not.toHaveProperty('ask_profile');
      // The question does not come back by itself.
      expect(entryOf(await open(NEW, 'One').getState())).not.toHaveProperty('ask_profile');
    });

    it('refuses another profile when somebody else has answered', async () => {
      const { data, open, change } = await choice();
      const [b, c] = [open(NEW, 'One'), open(NEW, 'Two')];
      const [seenB, seenC] = [await b.getState(), await c.getState()];
      await b.saveSettings(change(seenB, answer));
      await expect(c.saveSettings(change(seenC, { ...answer, profile_id: 'mine' }))).rejects.toMatchObject({
        message: expect.stringContaining('One changed the profile of this project') as string,
      });
      expect(data.docs.get(NEW_KEY)).toMatchObject({ profile_id: null });
    });

    it('refuses a copy when somebody else has answered, and saves it the second time', async () => {
      const { data, open, change } = await choice();
      const [b, c] = [open(NEW, 'Other User'), open(NEW, 'Test User')];
      const seen = await b.getState();
      await c.getState();
      await b.saveSettings(change(seen, answer));
      const copy = c.saveProfile(profile('Copy'), 'project');
      await expect(copy).rejects.toMatchObject({
        message: expect.stringContaining('Other User changed the profile of this project') as string,
      });
      expect(data.docs.get(NEW_KEY)).toMatchObject({ profile_id: null });
      expect(entryOf(await c.saveProfile(profile('Copy'), 'project')).profile_id).toBe('copy');
      expect(data.docs.get(NEW_KEY)).not.toHaveProperty('ask_profile');
    });

    it('refuses the answer after a copy of somebody else, also when a unit is saved with it', async () => {
      const { data, open, change } = await choice();
      const [b, c] = [open(NEW, 'One'), open(NEW, 'Two')];
      const [, seen] = [await b.getState(), await c.getState()];
      await b.saveProfile(profile('Copy'), 'project');
      const both = c.saveSettings(change(seen, { ...answer, team_units: { Alpha: 'count' } }));
      await expect(both).rejects.toMatchObject({
        message: expect.stringContaining('changed the profile of this project') as string,
      });
      expect(data.docs.get(NEW_KEY)).toMatchObject({ profile_id: 'copy', team_units: { Alpha: 'count' } });
    });

    it('keeps the copy of somebody else, and takes the same answer twice', async () => {
      const { data, open, change } = await choice();
      const [b, c, d] = ['One', 'Two', 'Three'].map((name) => open(NEW, name)) as [ExtClient, ExtClient, ExtClient];
      const seen = [await b.getState(), await c.getState(), await d.getState()] as const;
      await b.saveSettings(change(seen[0], answer));
      expect(entryOf(await c.saveSettings(change(seen[1], answer)))).not.toHaveProperty('ask_profile');
      await b.saveProfile(profile('Copy'), 'project');
      await expect(d.saveSettings(change(seen[2], answer))).rejects.toMatchObject({
        message: expect.stringContaining('One changed the profile of this project') as string,
      });
      expect(data.docs.get(NEW_KEY)).toMatchObject({ profile_id: 'copy' });
    });
  });

  it('adopts a default for the process only while it is still the collection default', async () => {
    const { data, open } = two();
    for (const id of ['old', 'new'])
      data.docs.set(`${PROFILES_COLLECTION}/${id}`, { id, format: 2, profile: { ...profile(id), id }, __etag: 1 });
    const defaults = (id: string, __etag: number) =>
      data.docs.set(SETTINGS_KEY, { id: SETTINGS_DOC_ID, default_profile_id: id, process_defaults: {}, __etag });
    defaults('old', 1);
    data.docs.set(PROJECT_KEY, { id: PROJECT_ID, profile_id: 'old', process_template_id: '', __etag: 1 });
    const a = open(PROJECT_ID, 'Test User');
    expect((await a.getState()).settings?.process_defaults).toEqual({ t1: 'old' });
    defaults('new', 2);
    await a.saveProfile(profile('Mine'), 'project');
    expect(data.docs.get(SETTINGS_KEY)).toMatchObject({ default_profile_id: 'new', process_defaults: {} });
  });

  it('keeps one version before, and goes back to the profile of the process', async () => {
    const { data, open, names } = two();
    const a = open(PROJECT_ID, 'Test User');
    await a.saveProfile(profile('Agile'), 'process');
    for (const name of ['One', 'Two', 'Three', 'Three']) await a.saveProfile(profile(name), 'project');
    const own = async () => (await a.getState()).profiles.find((p) => p.id === 'one');
    expect(await own()).toMatchObject({
      current: { profile: { name: 'Three' } },
      previous: { profile: { id: 'one', name: 'Two' }, saved_by: 'Test User' },
    });

    const settings = (await a.getState()).settings!;
    const back = { ...settings, projects: settings.projects.map((p) => ({ ...p, profile_id: null })) };
    const snap = await a.saveSettings({ settings: back, token: '' });
    expect(snap).toMatchObject({ profile: { name: 'Agile' }, profile_role: 'process' });
    expect(snap.settings?.projects[0]).toMatchObject({ profile_id: null, previous_profile_id: 'one' });
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ profile_id: null, previous_profile_id: 'one' });
    expect(names()).toEqual({ agile: 'Agile', one: 'Three' });
    expect(await own()).toMatchObject({ projects: [], previous: { profile: { name: 'Two' } } });

    await a.saveProfile(profile('Four'), 'project');
    expect(names()).toEqual({ agile: 'Agile', one: 'Four' });
    expect(await own()).toMatchObject({ projects: [PROJECT_ID], previous: { profile: { name: 'Three' } } });
  });

  it('keeps the types that a project shows although its team hides them, until it hides them', async () => {
    const { data, open } = two();
    const a = createStore(open(PROJECT_ID, 'Test User'));
    await a.load();
    await a.saveProfile(profile('Agile'), 'process');
    // Another page answered for another type meanwhile.
    data.docs.set(PROJECT_KEY, { ...data.docs.get(PROJECT_KEY)!, shown_types: ['Goal'], __etag: 90 });
    const overlay = a.get().snapshot!.settings!.projects[0]!.overlay;
    expect(await a.saveOverlay(overlay, ['Epic', 'Task'])).toBe(true);
    expect(data.docs.get(PROJECT_KEY)?.shown_types).toEqual(['Goal', 'Epic', 'Task']);
    expect(await a.saveOverlay({ ...overlay, hidden_types: ['Epic'] })).toBe(true);
    expect(data.docs.get(PROJECT_KEY)?.shown_types).toEqual(['Goal', 'Task']);
    await a.saveProfile(profile('Mine'), 'project', { ...overlay, hidden_types: ['Epic', 'Goal', 'Task'] });
    expect(data.docs.get(PROJECT_KEY)).not.toHaveProperty('shown_types');
  });

  it('gives the names of the projects it knows, and of its process, without a request of its own', async () => {
    const { data, open } = two();
    await open(OTHER, 'Other User').getState();
    data.docs.set(`${PROJECTS_COLLECTION}/unnamed`, { id: 'unnamed', __etag: 1 });
    data.docs.set(`${PROJECTS_COLLECTION}/hides`, { id: 'hides', overlay: { hidden_types: ['Epic'] }, __etag: 1 });
    expect(await open(PROJECT_ID, 'Test User').getState()).toMatchObject({
      project_names: { [PROJECT_ID]: '1', [OTHER]: '2' },
      project_hidden_types: { hides: ['Epic'] },
    });

    const project_info = vi.fn(async (_s: string, id: string) =>
      JSON.stringify({ id, name: 'Demo Project', process_template_id: 't1', process_name: 'Agile' }),
    );
    const { client } = setup({}, { project_info });
    await client.getState();
    expect((await client.getState()).process_name).toBe('Agile');
    expect(project_info).toHaveBeenCalledTimes(1);
  });

  it('names as exceptions only projects that it knows to be on the same process', async () => {
    const { data, open } = two();
    await open(OTHER, 'Other User').saveProfile(profile('Own'), 'project');
    const put = (id: string, process_template_id: string) =>
      data.docs.set(`${PROJECTS_COLLECTION}/${id}`, { id, profile_id: 'own', process_template_id, __etag: 1 });
    put('elsewhere', 't2');
    put('unknown', '');
    expect(await open(PROJECT_ID, 'Test User').getState()).toMatchObject({
      process_projects: [PROJECT_ID],
      process_exceptions: [OTHER],
    });
  });

  it('saves project settings in the document of the project only, and refuses to replace newer ones', async () => {
    const { data, open } = two();
    await open(OTHER, 'Other User').saveProfile(profile('Agile'), 'process');
    const [a, b] = [open(PROJECT_ID, 'Test User'), open(PROJECT_ID, 'Test User')];
    const filter = async (client: typeof a, wiql_filter: string, snap: AppSnapshot) =>
      client.saveSettings({
        settings: {
          ...snap.settings!,
          projects: snap.settings!.projects.map((p) => ({ ...p, overlay: { ...EMPTY_OVERLAY, wiql_filter } })),
        },
        token: '',
      });
    const [shownA, shownB] = [await a.getState(), await b.getState()];
    const rest = () => structuredClone([...data.docs].filter(([k]) => k !== PROJECT_KEY));
    const before = rest();
    const saved = await filter(a, '[a] = 1', shownA);
    expect(saved).toMatchObject({ profile_role: 'process', profile: { id: 'agile' }, data: null });
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ profile_id: null, overlay: { wiql_filter: '[a] = 1' } });

    await expect(filter(b, '[b] = 1', shownB)).rejects.toMatchObject({
      code: 'storage',
      message: expect.stringContaining('changed the settings of this project') as string,
    });
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ overlay: { wiql_filter: '[a] = 1' } });
    await filter(b, '[b] = 1', shownB);
    expect(data.docs.get(PROJECT_KEY)).toMatchObject({ overlay: { wiql_filter: '[b] = 1' } });
    expect(rest()).toEqual(before);
  });

  it('keeps the project settings of someone else when a team unit is saved with them', async () => {
    const { data, open } = two();
    const a = open(PROJECT_ID, 'Test User');
    const settings = (await a.getState()).settings!;
    const save = (wiql_filter: string) => {
      const doc = data.docs.get(PROJECT_KEY)!;
      const overlay = { ...EMPTY_OVERLAY, wiql_filter: 'theirs' };
      data.docs.set(PROJECT_KEY, { ...doc, overlay, saved_by: 'Other User', __etag: doc.__etag + 1 });
      const projects = settings.projects.map((p) => ({
        ...p,
        team_units: { Alpha: 'count' as const },
        overlay: { ...EMPTY_OVERLAY, wiql_filter },
      }));
      return a.saveSettings({ settings: { ...settings, projects }, token: '' });
    };
    await expect(save('mine')).rejects.toMatchObject({
      message: expect.stringContaining('Someone else changed the settings of this project') as string,
    });
    const kept = { overlay: { wiql_filter: 'theirs' }, team_units: { Alpha: 'count' } };
    expect(data.docs.get(PROJECT_KEY)).toMatchObject(kept);
  });

  it('copies its own profile when another project started using it after the page loaded', async () => {
    const { data, open, names } = two();
    const a = open(PROJECT_ID, 'Test User');
    await a.saveProfile(profile('Own'), 'project');
    data.docs.set(`${PROJECTS_COLLECTION}/${OTHER}`, { id: OTHER, profile_id: 'own', __etag: 1 });
    await a.saveProfile(profile('Changed'), 'project');
    expect(names()).toEqual({ own: 'Own', changed: 'Changed' });
  });
});

describe('extClient new profile fields', () => {
  const ACTIVATED = 'Microsoft.VSTS.Common.ActivatedDate';
  const NOTICE = 'Core notice, not shown here.';
  const SHARED_KEY = `${PROFILES_COLLECTION}/shared`;
  const activatedOf = (doc: unknown) => (doc as { profile: Profile }).profile.fields.activated_date;

  function seedOld(data: ReturnType<typeof setup>['data']) {
    const fields: Partial<Profile['fields']> = { ...profile().fields };
    delete fields.activated_date;
    const old = { ...profile('Shared'), id: 'shared', fields };
    data.docs.set(SHARED_KEY, { id: 'shared', format: 2, profile: old, __etag: 1 });
    data.docs.set(`${SETTINGS_COLLECTION}/${SETTINGS_DOC_ID}`, {
      id: SETTINGS_DOC_ID,
      format: 1,
      default_profile_id: 'shared',
      process_defaults: {},
      __etag: 1,
    });
  }

  function filling(server: string[]) {
    const calls = { reads: 0 };
    const override: Partial<WasmBridge> = {
      async fill_profile_fields(_s, profileJson, fieldsJson) {
        const p = JSON.parse(profileJson) as Profile;
        if (p.fields.activated_date !== null || p.declined_fields.includes('activated_date'))
          return JSON.stringify({ profile: null, notice: null, fields: null });
        let fields = JSON.parse(fieldsJson) as string[] | null;
        if (!fields) {
          calls.reads++;
          fields = server;
        }
        const set = fields.includes(ACTIVATED);
        const filled = { ...p, fields: { ...p.fields, activated_date: ACTIVATED } };
        return JSON.stringify({ profile: set ? filled : null, notice: set ? NOTICE : null, fields });
      },
    };
    return { calls, override };
  }

  it('shows and fetches with the filled profile, saves nothing by itself, and saves it when the user does', async () => {
    const { calls, override } = filling(['System.Title', ACTIVATED]);
    const { client, data, seen } = setup({}, override);
    seedOld(data);
    const store = createStore(client);
    await store.load();
    expect(store.get().snapshot!.profile!.fields.activated_date).toBe(ACTIVATED);

    expect(await store.refresh()).toBe(true);
    expect(store.get().notice).toBe(
      'Some fields missing from this profile were found on the server and are used now. Open Profile and save to keep them.',
    );
    expect(activatedOf({ profile: JSON.parse(seen.profiles.at(-1)!) })).toBe(ACTIVATED);
    expect(await store.refresh()).toBe(true);
    expect(store.get().notice).toBeNull();
    await store.load();
    expect(store.get().snapshot!.profile!.fields.activated_date).toBe(ACTIVATED);
    expect(activatedOf(data.docs.get(SHARED_KEY))).toBeUndefined();
    expect(data.docs.get(SHARED_KEY)!.__etag).toBe(1);
    expect(calls.reads).toBe(1);

    expect(await store.saveProfile(store.get().snapshot!.profile!, 'process')).toBe(true);
    expect(activatedOf(data.docs.get(SHARED_KEY))).toBe(ACTIVATED);
    expect(data.docs.get(SHARED_KEY)!.__etag).toBe(2);
  });

  it('finds the snapshot and past days of the last visit under the filled profile, in the hub and in a widget', async () => {
    const { override } = filling([ACTIVATED]);
    const fake = fakeSdk();
    seedOld(fake.data);
    const cache = memoryCacheStorage();
    const past = { instant: '2026-04-14T00:00:00Z', past: true, items: [], predecessors: [], dependencies: [] };
    const fetch_history = vi.fn(async () => JSON.stringify({ snapshots: [past], future: [], warnings: [] }));
    const bridge = { ...fakeBridge().bridge, ...override, fetch_history };
    const visit = (readOnly: boolean) =>
      createExtClient({ sdk: fake.sdk, bridge, host: HOST, themeStorage: null, now: () => NOW_MS, cache, readOnly });
    const request: HistoryRequest = { instants: [past.instant], iteration: null };
    const first = visit(false);
    await first.getState();
    await first.refresh();
    await first.history(request);
    const written = structuredClone([...fake.data.docs]);
    for (const readOnly of [false, true]) {
      const next = visit(readOnly);
      expect((await next.getState()).data).not.toBeNull();
      expect((await next.history(request)).snapshots).toEqual([past]);
    }
    expect(fetch_history).toHaveBeenCalledTimes(1);
    expect([...fake.data.docs]).toEqual(written);
  });

  it('gives the notice once per browser for each set of filled fields, without a refresh, and never to a widget', async () => {
    const { override } = filling([ACTIVATED]);
    const fake = fakeSdk();
    seedOld(fake.data);
    const bridge = { ...fakeBridge().bridge, ...override };
    const themeStorage = memoryStorage();
    const open = async (more: Partial<Parameters<typeof createExtClient>[0]> = {}) => {
      const client = createExtClient({ sdk: fake.sdk, bridge, host: HOST, themeStorage, cache: null, ...more });
      await client.getState();
      return client;
    };
    expect((await open({ readOnly: true })).takeNotice()).toBeNull();
    const first = await open();
    expect(first.takeNotice()).toBe(
      'Some fields missing from this profile were found on the server and are used now. Open Profile and save to keep them.',
    );
    expect((await first.refresh()).notice).toBeNull();
    expect((await open()).takeNotice()).toBeNull();

    const more: Partial<WasmBridge> = {
      async fill_profile_fields(_s, p) {
        const old = JSON.parse(p) as Profile;
        const fields = { ...old.fields, activated_date: ACTIVATED, target_date: 'Custom.Target' };
        return JSON.stringify({ profile: { ...old, fields }, notice: null, fields: [] });
      },
    };
    expect((await open({ bridge: { ...bridge, ...more } })).takeNotice()).toBe(
      'Some fields missing from this profile were found on the server and are used now. Open Profile and save to keep them.',
    );

    for (let page = 0; page < 2; page++) {
      const client = await open({ themeStorage: null });
      expect(client.takeNotice()).toBe(
        'Some fields missing from this profile were found on the server and are used now. Open Profile and save to keep them.',
      );
      await client.getState();
      expect(client.takeNotice()).toBeNull();
    }
  });

  it('fills the profile the project resolves to after a settings save, with no second lookup', async () => {
    const { calls, override } = filling([ACTIVATED]);
    const { client, data, seen } = setup({}, override);
    seedOld(data);
    const other = data.docs.get(SHARED_KEY)!;
    data.docs.set(`${PROFILES_COLLECTION}/other`, {
      ...other,
      id: 'other',
      profile: { ...(other.profile as Profile), id: 'other', name: 'Other' },
    });
    const { settings } = await client.getState();
    const next = await client.saveSettings({ settings: { ...settings!, default_profile_id: 'other' }, token: '' });
    expect([next.profile?.id, next.profile?.fields.activated_date]).toEqual(['other', ACTIVATED]);
    await client.history({ instants: ['2026-04-14T00:00:00Z'], iteration: null });
    expect(JSON.parse(seen.profiles.at(-1)!)).toEqual(next.profile);
    expect(calls.reads).toBe(1);
    expect(activatedOf(data.docs.get(`${PROFILES_COLLECTION}/other`))).toBeUndefined();
  });

  it('asks the server once per page load, also when that fails', async () => {
    const fill_profile_fields = vi.fn(async () => {
      throw JSON.stringify({ code: 'network', message: 'offline' });
    });
    const { client, data } = setup({}, { fill_profile_fields });
    seedOld(data);
    const store = createStore(client);
    await store.load();
    expect(await store.refresh()).toBe(true);
    expect(await store.refresh()).toBe(true);
    expect(fill_profile_fields).toHaveBeenCalledTimes(1);
    expect(store.get().snapshot!.profile!.fields.activated_date).toBeNull();
  });

  it('leaves the field unset when the server lacks it, and reads the field list once', async () => {
    const { calls, override } = filling(['System.Title']);
    const { client, data } = setup({}, override);
    seedOld(data);
    const store = createStore(client);
    await store.load();
    await store.refresh();
    await store.refresh();
    expect(activatedOf(data.docs.get(SHARED_KEY))).toBeUndefined();
    expect(data.docs.get(SHARED_KEY)!.__etag).toBe(1);
    expect(store.get().notice).toBeNull();
    expect(calls.reads).toBe(1);
    expect(store.get().snapshot!.profile!.fields.activated_date).toBeNull();
  });

  it('leaves a field the user declined unset, and saves nothing', async () => {
    const { override } = filling([ACTIVATED]);
    const { client, data, seen } = setup({}, override);
    seedOld(data);
    const doc = data.docs.get(SHARED_KEY)!;
    doc.profile = { ...(doc.profile as Profile), declined_fields: ['activated_date', 'activated_date'] };
    const store = createStore(client);
    await store.load();
    expect(store.get().snapshot!.profile!.declined_fields).toEqual(['activated_date']);

    expect(await store.refresh()).toBe(true);
    expect(activatedOf(data.docs.get(SHARED_KEY))).toBeUndefined();
    expect(data.docs.get(SHARED_KEY)!.__etag).toBe(1);
    expect(store.get().notice).toBeNull();
    expect((JSON.parse(seen.profiles.at(-1)!) as Profile).declined_fields).toEqual(['activated_date']);
  });

  it('never overwrites a newer save by someone else', async () => {
    const { override } = filling([ACTIVATED]);
    const { client, data } = setup({}, override);
    seedOld(data);
    const store = createStore(client);
    await store.load();
    const theirs = {
      ...profile('Theirs'),
      id: 'shared',
      fields: { ...profile().fields, activated_date: 'Custom.Started' },
    };
    data.docs.set(SHARED_KEY, { id: 'shared', format: 2, profile: theirs, saved_by: 'Other User', __etag: 5 });

    expect(await store.refresh()).toBe(true);
    expect(await store.saveProfile(store.get().snapshot!.profile!, 'process')).toBe(false);
    expect(activatedOf(data.docs.get(SHARED_KEY))).toBe('Custom.Started');
    expect(data.docs.get(SHARED_KEY)!.__etag).toBe(5);
  });
});

describe('extClient openItem', () => {
  it('opens the work item dialog without waiting for it to close', async () => {
    const openWorkItem = vi.fn(() => new Promise<never>(() => undefined));
    const { client } = setup({ [SERVICE.workItemForm]: { openWorkItem } });
    await expect(client.openItem(42)).resolves.toBeNull();
    await Promise.resolve();
    expect(openWorkItem).toHaveBeenCalledWith(42);
  });
});

describe('extClient token handling', () => {
  it('keeps the token out of state, errors, storage, documents and the console', async () => {
    const logs: unknown[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void logs.push(args));
    }
    const { client, data, seen, storage } = setup({ [SERVICE.workItemForm]: { openWorkItem: async () => undefined } });
    const store = createStore(client);
    const states: unknown[] = [];
    store.subscribe((s) => states.push(s));

    await store.load();
    await store.saveProfile(profile(), 'process');
    await store.detectProfile();
    await store.listPresets();
    await store.refresh();
    await store.saveSettings({
      settings: { ...store.get().snapshot!.settings!, theme: 'dark' },
      token: 'typed-in-form',
    });
    await store.clearToken();
    await store.openItem(7);

    expect(seen.tokens).toEqual([TOKEN, TOKEN, TOKEN]);
    expect(data.tokens.every((t) => t === TOKEN)).toBe(true);
    expect(store.get().error).toBeNull();
    expect(storage.map.get(THEME_KEY)).toBe('dark');
    for (const where of [states, [...storage.map], [...data.docs.values()], logs, seen.settings]) {
      const text = JSON.stringify(where);
      expect(text).not.toContain(TOKEN);
      expect(text).not.toContain('typed-in-form');
    }
  });

  it('removes a bare token from an extension data failure, also across the cut', async () => {
    const refuse = async () => {
      throw { status: 500, message: `${TOKEN} ${'x'.repeat(280)} ${TOKEN} refused` };
    };
    const { client } = setup({
      [SERVICE.extensionData]: { getExtensionDataManager: async () => ({ getDocument: refuse, getDocuments: refuse }) },
    });
    const error = (await client.saveProfile(profile(), 'process', null).catch((e: unknown) => e)) as AppError;
    expect(error).toMatchObject({ code: 'storage' });
    expect(error.message).toContain(`(HTTP 500): <redacted> ${'x'.repeat(280)} <redact`);
    expect(error.message).not.toContain(TOKEN.slice(0, 5));
  });

  it('hides a secret next to the token in an extension data failure', async () => {
    const refuse = async () => {
      throw { status: 500, message: `at https://OTHERSECRET:${TOKEN}@tfs.example.com` };
    };
    const { client } = setup({
      [SERVICE.extensionData]: { getExtensionDataManager: async () => ({ getDocument: refuse, getDocuments: refuse }) },
    });
    const error = (await client.saveProfile(profile(), 'process', null).catch((e: unknown) => e)) as AppError;
    expect(error.message).toContain('at https://<redacted>@tfs.example.com');
  });

  it('redacts credentials from bridge and extension data failures', async () => {
    const logs: unknown[] = [];
    for (const m of ['log', 'info', 'warn', 'error', 'debug'] as const) {
      vi.spyOn(console, m).mockImplementation((...args: unknown[]) => void logs.push(args));
    }
    const { client, data, storage } = setup(
      {},
      {
        fetch_snapshot: async () => {
          throw JSON.stringify({ code: 'auth', message: `401 for Authorization: Bearer ${TOKEN}` });
        },
        detect_profile: () => {
          throw new Error(`failed with Basic ${TOKEN}`);
        },
        list_presets: () => {
          throw `Negotiate ${TOKEN}`;
        },
      },
    );
    const store = createStore(client);
    const errors: unknown[] = [];
    store.subscribe((s) => void (s.error && errors.push(s.error)));

    data.failing.add('get');
    data.failing.add('list');
    expect(await store.load()).toBe(true);
    expect(store.get().snapshot!.profile).toBeNull();
    expect(await store.refresh()).toBe(false);
    expect(store.get().error).toMatchObject({ code: 'storage' });
    expect(await store.saveProfile(profile(), 'process')).toBe(false);

    data.failing.clear();
    data.failing.add('create');
    expect(await store.saveProfile(profile(), 'process')).toBe(false);

    data.failing.clear();
    expect(await store.saveProfile(profile(), 'process')).toBe(true);
    data.failing.add('update');
    expect(await store.saveProfile(store.get().snapshot!.profile!, 'process')).toBe(false);

    data.failing.clear();
    expect(await store.refresh()).toBe(false);
    expect(store.get().error).toMatchObject({ code: 'auth' });
    expect(await store.detectProfile()).toBeUndefined();
    expect(await store.listPresets()).toBeUndefined();

    expect(errors.length).toBeGreaterThanOrEqual(7);
    for (const where of [errors, logs, [...storage.map]]) {
      const text = JSON.stringify(where);
      expect(text).not.toContain(TOKEN);
    }
    expect(JSON.stringify(errors)).toContain('<redacted>');
  });
});

describe('extClient history', () => {
  it('keeps past snapshots for the page and asks only for the others, until the scope changes', async () => {
    const asked: string[][] = [];
    const { client } = setup(
      {},
      {
        async fetch_history(_s: string, _p: string, request_json: string) {
          const { instants } = JSON.parse(request_json) as HistoryRequest;
          asked.push(instants);
          const snapshots = instants.map((i) => ({
            instant: i.replace(/\.\d+Z$/, 'Z'),
            past: i < '2030',
            items: [],
            predecessors: [],
            dependencies: [],
          }));
          return JSON.stringify({ snapshots, future: [], warnings: [] });
        },
      },
    );
    await client.getState();
    await client.saveProfile(profile('Mine'), 'process');
    const request: HistoryRequest = {
      instants: ['2031-01-01T00:00:00Z', '2026-04-14T00:00:00.000Z', '2026-04-14T00:00:00Z'],
      iteration: 'Atlas\\Sprint 8',
    };
    const first = await client.history(request);
    expect(first.snapshots.map((s) => s.instant)).toEqual(['2031-01-01T00:00:00Z', '2026-04-14T00:00:00Z']);
    expect(await client.history(request)).toEqual(first);
    expect(asked).toEqual([request.instants, ['2031-01-01T00:00:00Z']]);
    await client.history({ ...request, iteration: null });
    expect(asked[2]).toEqual(request.instants);
    await client.saveProfile(profile('Mine'), 'process', { ...EMPTY_OVERLAY, wiql_filter: '[x] = 1' });
    await client.history(request);
    expect(asked[3]).toEqual(request.instants);
  });

  it('keeps the past snapshots of each team scope across team switches', async () => {
    const asked: { team: string; instants: string[] }[] = [];
    const { client } = setup(
      {},
      {
        async fetch_history(settings_json: string, _p: string, request_json: string) {
          const { instants } = JSON.parse(request_json) as HistoryRequest;
          const team = (JSON.parse(settings_json) as Settings).projects[0]?.team ?? '';
          asked.push({ team, instants });
          const snapshots = instants.map((instant) => ({
            instant,
            past: instant < '2030',
            items: [],
            predecessors: [],
            dependencies: [],
          }));
          return JSON.stringify({ snapshots, future: [], warnings: [] });
        },
      },
    );
    await client.getState();
    await client.saveProfile(profile('Mine'), 'process');
    const request: HistoryRequest = { instants: ['2026-04-14T00:00:00Z', '2031-01-01T00:00:00Z'], iteration: null };
    const pick = async (team: string) => {
      const snap = await client.getState();
      const projects = snap.settings!.projects.map((p) => ({ ...p, team }));
      await client.saveSettings({ settings: { ...snap.settings!, projects }, token: '' });
    };
    await client.history(request);
    await pick('Team A');
    await client.history(request);
    await pick('');
    await client.history(request);
    await pick('Team A');
    await client.history(request);
    expect(asked).toEqual([
      { team: '', instants: request.instants },
      { team: 'Team A', instants: request.instants },
      { team: '', instants: ['2031-01-01T00:00:00Z'] },
      { team: 'Team A', instants: ['2031-01-01T00:00:00Z'] },
    ]);
  });

  it('checks every request with the core rule, also when the cache holds all of it', async () => {
    const refused = JSON.stringify({ code: 'invalid_input', message: 'Too many history instants (at most 60).' });
    let fail = false;
    let fetches = 0;
    const { client } = setup(
      {},
      {
        check_history_request: () => {
          if (fail) throw refused;
        },
        async fetch_history(_s: string, _p: string, request_json: string) {
          fetches += 1;
          const { instants } = JSON.parse(request_json) as HistoryRequest;
          const snapshots = instants.map((instant) => ({
            instant,
            past: true,
            items: [],
            predecessors: [],
            dependencies: [],
          }));
          return JSON.stringify({ snapshots, future: [], warnings: [] });
        },
      },
    );
    await client.getState();
    await client.saveProfile(profile('Mine'), 'process');
    const request: HistoryRequest = { instants: ['2026-04-14T00:00:00Z'], iteration: null };
    await client.history(request);
    fail = true;
    await expect(client.history(request)).rejects.toEqual(JSON.parse(refused));
    expect(fetches).toBe(1);
  });
});
