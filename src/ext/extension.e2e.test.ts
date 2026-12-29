import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import scenarioText from '../../tools/scenario/scenario.json?raw';
import type { AppError } from '../api/generated/AppError';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { SnapshotParts, WasmBridge } from './bridge';
import { profileNotice, projectsUsing } from '../domain/settings';
import { createExtClient } from './extClient';
import { LEGACY_COLLECTION, PROFILES_COLLECTION } from './profileStore';
import { connectHost, SERVICE, type ExtDocument, type IExtensionDataService } from './sdk';
import { fakeSdk, TOKEN } from './testing';

type Env = Record<string, string | undefined>;
const env: Env = (globalThis as { process?: { env: Env } }).process?.env ?? {};
const PKG = env.ADOMAP_E2E_PKG;
const MARKER = '/__e2e_done';
const MOCK_BIN = env.ADOMAP_E2E_MOCK_BIN;

// The few Node APIs used, typed here: the project has no @types/node.
interface ChildProcess {
  stdout: { setEncoding(e: string): void; on(ev: 'data', cb: (chunk: string) => void): void };
  on(ev: 'exit', cb: (code: number | null) => void): void;
  kill(): boolean;
}
interface NodeApis {
  spawn(cmd: string, args: string[], opts: { stdio: string[] }): ChildProcess;
  readFileSync(path: string): Uint8Array<ArrayBuffer>;
  pathToFileURL(path: string): URL;
}
async function nodeApis(): Promise<NodeApis> {
  // Variables, so neither Vite nor the typechecker looks for the modules' types.
  const [cp, fs, url] = ['node:child_process', 'node:fs', 'node:url'];
  const [{ spawn }, { readFileSync }, { pathToFileURL }] = await Promise.all([
    import(/* @vite-ignore */ cp),
    import(/* @vite-ignore */ fs),
    import(/* @vite-ignore */ url),
  ]);
  return { spawn, readFileSync, pathToFileURL } as NodeApis;
}

interface ScenarioItem {
  key: string;
  type: string;
  title: string;
  state: string;
  parent: string | null;
  iteration: string;
  area?: string;
  tags: string[];
  points: number | null;
  priority: number | null;
  assignee: string | null;
}
interface ScenarioBacklog {
  rank: number;
  types: string[];
}
interface ScenarioTeam {
  name: string;
  iterations: string[];
  areas: { path: string; includeChildren: boolean }[];
  workingDays?: string[];
}
interface Scenario {
  collection: string;
  project: string;
  process: { backlogs: { portfolio: ScenarioBacklog[]; requirement: ScenarioBacklog; task: ScenarioBacklog } };
  iterations: { path: string; start: string | null; finish: string | null }[];
  items: ScenarioItem[];
  teams: ScenarioTeam[];
  dependencies: { predecessor: string; successor: string }[];
}
const sc = JSON.parse(scenarioText) as Scenario;
// Legacy 0.3 profile WIQL filter; the mock ignores filters while the core validates them.
const FILTER_V1 = "[Synthetic.Field] <> 'x'";
const T1 = '00000000-0000-4000-8000-0000000000a1';
const T2 = '00000000-0000-4000-8000-0000000000a2';
const PROJECT_B = '00000000-0000-4000-8000-0000000000e3';
const PROJECT_OLD = '00000000-0000-4000-8000-0000000000e4';
const MOCK_PROJECT = '00000000-0000-4000-8000-000000000001';
const docsIn = (docs: Map<string, ExtDocument>, collection: string): string[] =>
  [...docs.keys()].filter((k) => k.startsWith(`${collection}/`));
const idOf = new Map(sc.items.map((it, i) => [it.key, i + 1]));

function expectedLevels(): string[][] {
  const b = sc.process.backlogs;
  const portfolio = [...b.portfolio].sort((x, y) => y.rank - x.rank);
  return [...portfolio, b.requirement, b.task].map((l) => l.types);
}

function inTeamAreas(team: ScenarioTeam, it: ScenarioItem): boolean {
  const area = it.area ?? sc.project;
  return team.areas.some((a) => area === a.path || (a.includeChildren && area.startsWith(`${a.path}\\`)));
}

function teamKeys(team: ScenarioTeam, profile: Profile): Set<string> {
  const onLevel = (key: string) =>
    profile.levels.some((l) => l.types.includes(sc.items.find((i) => i.key === key)!.type));
  const keys = new Set(sc.items.filter((it) => inTeamAreas(team, it)).map((it) => it.key));
  for (;;) {
    const parents = sc.items
      .filter((it) => keys.has(it.key) && it.parent !== null && !keys.has(it.parent) && onLevel(it.parent))
      .map((it) => it.parent!);
    if (parents.length === 0) return keys;
    parents.forEach((k) => keys.add(k));
  }
}

function checkSnapshot(snap: Snapshot, profile: Profile, team?: ScenarioTeam, warnings = 0): void {
  expect(snap.warnings, snap.warnings.join('; ')).toHaveLength(warnings);
  const selected = team ? teamKeys(team, profile) : null;
  const visible = (it: ScenarioItem) =>
    profile.levels.some((l) => l.types.includes(it.type)) &&
    !profile.hidden_types.includes(it.type) &&
    !profile.hidden_states.includes(it.state) &&
    (!selected || selected.has(it.key));
  const expected = sc.items.map((it, i) => ({ id: i + 1, it })).filter(({ it }) => visible(it));
  expect(snap.items.map((w) => w.id).sort((a, b) => a - b)).toEqual(expected.map((e) => e.id));
  for (const { id, it } of expected) {
    const w = snap.items.find((x) => x.id === id);
    expect(w, it.key).toBeDefined();
    expect(
      {
        title: w?.title,
        item_type: w?.item_type,
        state: w?.state,
        parent: w?.parent,
        iteration: w?.iteration,
        tags: w?.tags,
        points: w?.points,
        priority: w?.priority,
        assignee: w?.assignee,
      },
      it.key,
    ).toEqual({
      title: it.title,
      item_type: it.type,
      state: it.state,
      parent: it.parent === null ? null : (idOf.get(it.parent) ?? -1),
      iteration: it.iteration,
      tags: it.tags,
      points: it.points ?? null,
      priority: it.priority ?? null,
      assignee: it.assignee ?? null,
    });
    expect(w?.url.endsWith(`/_workitems/edit/${id}`), w?.url).toBe(true);
  }
  const iterations = team ? team.iterations.map((p) => sc.iterations.find((i) => i.path === p)!) : sc.iterations;
  expect(snap.iterations.map((i) => [i.path, i.start, i.finish])).toEqual(
    iterations.map((i) => [i.path, i.start, i.finish]),
  );
  const fetched = new Set(expected.map((e) => e.id));
  const pairs = (ds: { predecessor: number; successor: number }[]) =>
    ds.map((d) => `${d.predecessor}>${d.successor}`).sort();
  expect(pairs(snap.dependencies)).toEqual(
    pairs(
      sc.dependencies
        .map((d) => ({ predecessor: idOf.get(d.predecessor)!, successor: idOf.get(d.successor)! }))
        .filter((d) => fetched.has(d.predecessor) && fetched.has(d.successor)),
    ),
  );
}

describe.skipIf(!PKG || !MOCK_BIN)('extension end to end: wasm bridge + client + fake host + adomap-mock', () => {
  let mock: ChildProcess | undefined;
  let baseUrl = '';
  const requests: string[] = [];
  let bridge: WasmBridge;

  beforeAll(async () => {
    const node = await nodeApis();
    const glue = (await import(/* @vite-ignore */ node.pathToFileURL(`${PKG}/adomap_wasm.js`).href)) as WasmBridge & {
      default(o: { module_or_path: BufferSource }): Promise<unknown>;
    };
    await glue.default({ module_or_path: node.readFileSync(`${PKG}/adomap_wasm_bg.wasm`) });
    bridge = glue;

    const child = node.spawn(MOCK_BIN!, ['--bearer', TOKEN, '--print-requests', '--fixed-dates', '--port', '0'], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    mock = child;
    baseUrl = await new Promise<string>((resolve, reject) => {
      let buffered = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        buffered += chunk;
        let nl: number;
        while ((nl = buffered.indexOf('\n')) >= 0) {
          const line = buffered.slice(0, nl).trim();
          buffered = buffered.slice(nl + 1);
          if (line.startsWith('listening on ')) resolve(line.slice('listening on '.length));
          else if (line.startsWith('request: ')) requests.push(line.slice('request: '.length));
        }
      });
      child.on('exit', (code) => reject(new Error(`adomap-mock exited (${code})`)));
    });
  }, 30_000);

  afterAll(() => {
    mock?.kill();
  });

  async function hostFor(extensionData: IExtensionDataService, id: string, template: string) {
    const fake = fakeSdk({
      project: { id, name: sc.project },
      services: {
        [SERVICE.location]: { getResourceAreaLocation: async () => `${baseUrl}/${encodeURIComponent(sc.collection)}` },
        [SERVICE.extensionData]: extensionData,
      },
    });
    return { sdk: fake.sdk, host: await connectHost(fake.sdk), projectProcess: async () => template };
  }

  // The log comes from the mock's stdout, which may lag the last response: send a marker
  // request and wait until it is logged, so every earlier request is in the log too.
  async function logged(): Promise<string[]> {
    const seen = requests.length;
    await fetch(`${baseUrl}${MARKER}`).then((r) => r.arrayBuffer());
    for (let i = 0; i < 100 && !requests.includes(`GET ${MARKER}`, seen); i++)
      await new Promise((r) => setTimeout(r, 20));
    expect(requests.at(-1)).toBe(`GET ${MARKER}`);
    return requests.filter((r) => !r.includes(MARKER));
  }

  it('detects, saves (validated), refreshes, and sends only allowed requests', async () => {
    const fake = fakeSdk({
      project: { id: '00000000-0000-4000-8000-0000000000e2', name: sc.project },
      services: {
        [SERVICE.location]: { getResourceAreaLocation: async () => `${baseUrl}/${encodeURIComponent(sc.collection)}` },
      },
    });
    const host = await connectHost(fake.sdk);
    const deps = {
      sdk: fake.sdk,
      bridge,
      host,
      themeStorage: null,
      pageProtocol: 'http:',
      projectProcess: async () => T1,
    };
    const client = createExtClient(deps);

    const state = await client.getState();
    expect(state.profile).toBeNull();
    expect(state.settings?.connection).toMatchObject({ server_url: baseUrl, collection: sc.collection });
    expect(state.settings?.projects.map((p) => p.name)).toEqual([sc.project]);

    const detection = await client.detectProfile();
    expect(detection.profile.levels.map((l) => l.types)).toEqual(expectedLevels());

    const checked = await client.checkProcess();
    expect(checked.profile.starting_point!.dependencies).toBeUndefined();
    expect(detection.profile.starting_point).toMatchObject(checked.profile.starting_point!);

    const refused = (await client
      .saveProfile({ ...detection.profile, levels: [] }, 'process')
      .catch((e: unknown) => e)) as AppError;
    expect(refused.code).toBe('invalid_input');
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toEqual([]);

    const first = await client.saveProfile(detection.profile, 'process');
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toHaveLength(1);
    expect(client.profileMeta()?.saved_by).toBe('Test User');
    const shared = first.profile!;
    expect(shared).toEqual({ ...detection.profile, id: shared.id, process_template_id: T1 });

    const reloaded = createExtClient(deps);
    const loaded = await reloaded.getState();
    expect(loaded.profile).toEqual(shared);
    const refreshed = await reloaded.refresh();
    expect(refreshed.data.items.length).toBeGreaterThan(0);
    checkSnapshot(refreshed.data, detection.profile);
    expect(refreshed.data.calendar).toEqual({ working_days: sc.teams[0]!.workingDays, days_off: [] });
    const withTeam = (team: string) =>
      JSON.stringify({ ...loaded.settings!, projects: loaded.settings!.projects.map((p) => ({ ...p, team })) });
    const fetchFor = async (team: string) =>
      JSON.parse(
        await bridge.fetch_snapshot(withTeam(team), JSON.stringify(shared), 'all', () => fake.sdk.getAccessToken()),
      ) as Snapshot;
    const team = sc.teams[1]!;
    const scoped = await fetchFor(team.name);
    checkSnapshot(scoped, shared, team);
    expect(scoped.items.length).toBeLessThan(refreshed.data.items.length);
    const unknown = await fetchFor('No Such Team');
    checkSnapshot(unknown, shared, undefined, 3);
    expect(unknown.calendar).toBeNull();
    expect(JSON.stringify(refreshed)).not.toContain(TOKEN);

    const other = { ...deps, ...(await hostFor(fake.data.service, PROJECT_B, T1)) };
    const b = createExtClient(other);
    const bState = await b.getState();
    expect(bState.profile).toEqual(shared);
    expect(bState.profile_source).toBe('process_default');
    expect(projectsUsing(bState, shared.id).sort()).toEqual([host.projectId, PROJECT_B].sort());
    checkSnapshot((await b.refresh()).data, shared);
    expect(profileNotice(await createExtClient(deps).getState())?.text).toBe(
      `Uses profile "${shared.name}", shared with 1 other project.`,
    );

    const hidden = sc.items[0]!.state;
    await b.saveProfile({ ...shared, hidden_states: [hidden] }, 'process');
    const aAfter = await createExtClient(deps).getState();
    expect(aAfter.profile?.hidden_states).toEqual([hidden]);
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toHaveLength(1);

    const forked = await b.saveProfile({ ...aAfter.profile!, id: '', name: 'Fork', hidden_states: [] }, 'project');
    expect([forked.profile?.name, forked.profile_source]).toEqual(['Fork', 'pinned']);
    expect(forked.settings?.process_defaults).toEqual({ [T1]: shared.id });
    expect((await createExtClient(deps).getState()).profile?.id).toBe(shared.id);
    expect(projectsUsing(forked, shared.id)).toEqual([host.projectId]);

    for (const id of [forked.profile!.id, shared.id]) {
      expect(((await b.deleteProfile(id).catch((e: unknown) => e)) as AppError).code, id).toBe('invalid_input');
    }
    const spare = { ...shared, id: 'spare', name: 'Spare' };
    fake.data.docs.set(`${PROFILES_COLLECTION}/spare`, { id: 'spare', format: 2, profile: spare, __etag: 1 });
    const deleted = await b.deleteProfile('spare');
    expect(deleted.profiles.map((p) => p.id).sort()).toEqual([forked.profile!.id, shared.id].sort());
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toHaveLength(2);

    const v1: Record<string, unknown> = { ...detection.profile, format: 1, wiql_filter: FILTER_V1 };
    delete v1.id;
    delete v1.process_template_id;
    const legacyKey = `${LEGACY_COLLECTION}/profile-${PROJECT_OLD}`;
    const legacy = {
      id: `profile-${PROJECT_OLD}`,
      profile: v1,
      saved_by: 'Old User',
      saved_at: 1_700_000_000,
      __etag: 4,
    };
    fake.data.docs.set(legacyKey, structuredClone(legacy));
    const oldDeps = { ...deps, ...(await hostFor(fake.data.service, PROJECT_OLD, T2)) };
    const before = structuredClone([...fake.data.docs]);
    const oldClient = createExtClient(oldDeps);
    const old = await oldClient.getState();
    expect(old.warnings).toEqual([]);
    expect(old.profile).toEqual({ ...detection.profile, id: '', process_template_id: '' });
    expect(old.profile_source).toBe('pinned');
    expect(old.settings?.projects[0]?.overlay.wiql_filter).toBe(FILTER_V1);
    checkSnapshot((await oldClient.refresh()).data, detection.profile);
    expect([...fake.data.docs]).toEqual(before);
    const moved = await oldClient.saveProfile(old.profile!, 'process');
    const movedId = moved.profile!.id;
    expect(moved.profile).toEqual({ ...detection.profile, id: movedId, process_template_id: T2 });
    expect(moved.settings?.projects[0]?.overlay.wiql_filter).toBe(FILTER_V1);
    expect(moved.settings?.process_defaults[T2]).toBe(movedId);
    expect(fake.data.docs.get(legacyKey)).toEqual(legacy);
    const count = docsIn(fake.data.docs, PROFILES_COLLECTION).length;
    expect((await createExtClient(oldDeps).getState()).profile?.id).toBe(movedId);
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toHaveLength(count);

    const sent = await logged();

    const projectRoot = `/${encodeURIComponent(sc.collection)}/${encodeURIComponent(sc.project)}/_apis/wit/`;
    const allowedPosts = [`${projectRoot}wiql`, `${projectRoot}workitemsbatch`];
    expect(sent.length).toBeGreaterThan(0);
    for (const r of sent) {
      const [method = '', target = ''] = r.split(' ');
      const path = target.split('?')[0];
      expect(method === 'GET' || (method === 'POST' && allowedPosts.includes(path ?? '')), r).toBe(true);
    }
    expect(sent.some((r) => r.startsWith('POST '))).toBe(true);
  }, 60_000);

  it('reads only its own project to learn the process', async () => {
    const fake = fakeSdk({
      project: { id: MOCK_PROJECT, name: sc.project },
      services: {
        [SERVICE.location]: { getResourceAreaLocation: async () => `${baseUrl}/${encodeURIComponent(sc.collection)}` },
      },
    });
    const before = (await logged()).length;
    const client = createExtClient({
      sdk: fake.sdk,
      bridge,
      host: await connectHost(fake.sdk),
      themeStorage: null,
      pageProtocol: 'http:',
    });
    const state = await client.getState();
    expect(state.settings?.projects[0]?.process_template_id).not.toBe('');
    const sent = (await logged()).slice(before);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain(`/_apis/projects/${MOCK_PROJECT}?`);
  });

  it('reads only the parts of a snapshot each widget draws', async () => {
    const settings = JSON.stringify({
      format: 2,
      connection: { server_url: baseUrl, collection: sc.collection, allow_http: true },
      projects: [{ id: MOCK_PROJECT, name: sc.project, team: sc.teams[0]!.name }],
      active_project: MOCK_PROJECT,
    });
    const token = async () => TOKEN;
    const { profile } = JSON.parse(await bridge.detect_profile(settings, token)) as { profile: Profile };
    const read = async (parts: SnapshotParts) => {
      const before = (await logged()).length;
      const snap = JSON.parse(await bridge.fetch_snapshot(settings, JSON.stringify(profile), parts, token)) as Snapshot;
      return { snap, count: (await logged()).length - before };
    };
    const [all, burndown, cards] = [await read('all'), await read('burndown'), await read('cards')];
    const linked = await read('linked_cards');
    // The whole snapshot has the sprints of all teams for their dates, and what the profile does not know; no widget
    // reads them.
    expect([all.count, burndown.count, cards.count, linked.count]).toEqual([15, 6, 4, 5]);
    expect(all.snap.project_iterations?.length).toBeGreaterThan(0);
    expect(all.snap.unknown).toEqual({ links: [], states: [] });
    const drawn = { ...all.snap, project_iterations: [], unknown: undefined };
    expect(burndown.snap).toEqual(drawn);
    expect(cards.snap).toEqual({ ...drawn, calendar: null });
    expect(linked.snap).toEqual(cards.snap);
  });
});
