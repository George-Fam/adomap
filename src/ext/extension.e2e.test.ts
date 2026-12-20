// End to end for the web extension: the built wasm bridge, the extension client and the fake SDK
// host of `testing.ts`, against a running `adomap-mock` that accepts the host's Bearer token.
// Run it with `scripts/e2e-ext.sh`, which builds the wasm package and the mock and sets
// ADOMAP_E2E_PKG and ADOMAP_E2E_MOCK_BIN. Without them it is skipped. Expected values come from
// the scenario file, not retyped. No new dependency: Node's own modules, loaded at run time.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import scenarioText from '../../tools/scenario/scenario.json?raw';
import type { AppError } from '../api/generated/AppError';
import type { Profile } from '../api/generated/Profile';
import type { Snapshot } from '../api/generated/Snapshot';
import type { WasmBridge } from './bridge';
import { profileNotice, projectsUsing } from '../domain/settings';
import { createExtClient } from './extClient';
import { LEGACY_COLLECTION, PROFILES_COLLECTION } from './profileStore';
import { connectHost, SERVICE, type ExtDocument, type IExtensionDataService } from './sdk';
import { fakeSdk, TOKEN } from './testing';

type Env = Record<string, string | undefined>;
const env: Env = (globalThis as { process?: { env: Env } }).process?.env ?? {};
const PKG = env.ADOMAP_E2E_PKG;
/** Sent by the test itself after the flow; the only request outside the project allowed in the log. */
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
/** The mock gives `items[i]` the id `i + 1`. */
/** A WIQL filter as 0.3 stored it in the profile. The mock ignores filters; the core checks it. */
const FILTER_V1 = "[Synthetic.Field] <> 'x'";
/** Synthetic process template ids and project ids. */
const T1 = '00000000-0000-4000-8000-0000000000a1';
const T2 = '00000000-0000-4000-8000-0000000000a2';
const PROJECT_B = '00000000-0000-4000-8000-0000000000e3';
const PROJECT_OLD = '00000000-0000-4000-8000-0000000000e4';
const docsIn = (docs: Map<string, ExtDocument>, collection: string): string[] =>
  [...docs.keys()].filter((k) => k.startsWith(`${collection}/`));
const idOf = new Map(sc.items.map((it, i) => [it.key, i + 1]));

/** Levels top-down: portfolio by rank (highest first), then requirements, then tasks. */
function expectedLevels(): string[][] {
  const b = sc.process.backlogs;
  const portfolio = [...b.portfolio].sort((x, y) => y.rank - x.rank);
  return [...portfolio, b.requirement, b.task].map((l) => l.types);
}

/** Whether the item is in one of the team's areas (`includeChildren`: the paths under it too). */
function inTeamAreas(team: ScenarioTeam, it: ScenarioItem): boolean {
  const area = it.area ?? sc.project;
  return team.areas.some((a) => area === a.path || (a.includeChildren && area.startsWith(`${a.path}\\`)));
}

/** Keys a team's fetch selects: the items in its areas, then their parents (context) up the profile's levels. */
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

/** The scenario's items, iterations and links (with `team`, its items and their parents, and its sprints), and `warnings` warnings. */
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
  /** `METHOD path?query`, as the mock printed them. */
  const requests: string[] = [];
  let bridge: WasmBridge;

  beforeAll(async () => {
    const node = await nodeApis();
    const glue = (await import(/* @vite-ignore */ node.pathToFileURL(`${PKG}/adomap_wasm.js`).href)) as WasmBridge & {
      default(o: { module_or_path: BufferSource }): Promise<unknown>;
    };
    // As in the hub: WebAssembly.instantiate on the bytes.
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

  /** Another project's hub, on the mock's project, sharing the extension data of the first. */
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

  it('detects, saves (validated), refreshes, and sends only allowed requests', async () => {
    const fake = fakeSdk({
      project: { id: '00000000-0000-4000-8000-0000000000e2', name: sc.project },
      services: {
        [SERVICE.location]: { getResourceAreaLocation: async () => `${baseUrl}/${encodeURIComponent(sc.collection)}` },
      },
    });
    const host = await connectHost(fake.sdk);
    // Without #9's project list in this test, each project's process is given here.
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

    // The core rule refuses a profile without levels; no profile is written.
    const refused = (await client
      .saveProfile({ ...detection.profile, levels: [] })
      .catch((e: unknown) => e)) as AppError;
    expect(refused.code).toBe('invalid_input');
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toEqual([]);

    const first = await client.saveProfile(detection.profile);
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toHaveLength(1);
    expect(client.profileMeta()?.saved_by).toBe('Test User');
    const shared = first.profile!;
    // A new profile takes the project's process.
    expect(shared).toEqual({ ...detection.profile, id: shared.id, process_template_id: T1 });

    // A new page load reads the shared profile back from extension data, then refreshes.
    const reloaded = createExtClient(deps);
    const loaded = await reloaded.getState();
    expect(loaded.profile).toEqual(shared);
    const refreshed = await reloaded.refresh();
    expect(refreshed.data.items.length).toBeGreaterThan(0);
    checkSnapshot(refreshed.data, detection.profile);
    // The whole project: the default team's working days, no team days off.
    expect(refreshed.data.calendar).toEqual({ working_days: sc.teams[0]!.workingDays, days_off: [] });
    // The bridge scopes the fetch to a named team; the hub sends '' (the whole project).
    const withTeam = (team: string) =>
      JSON.stringify({ ...loaded.settings!, projects: loaded.settings!.projects.map((p) => ({ ...p, team })) });
    const fetchFor = async (team: string) =>
      JSON.parse(
        await bridge.fetch_snapshot(withTeam(team), JSON.stringify(shared), () => fake.sdk.getAccessToken()),
      ) as Snapshot;
    const team = sc.teams[1]!;
    const scoped = await fetchFor(team.name);
    checkSnapshot(scoped, shared, team);
    expect(scoped.items.length).toBeLessThan(refreshed.data.items.length);
    // A team the server does not know: the project scope, with a warning for areas, sprints and working days.
    const unknown = await fetchFor('No Such Team');
    checkSnapshot(unknown, shared, undefined, 3);
    expect(unknown.calendar).toBeNull();
    expect(JSON.stringify(refreshed)).not.toContain(TOKEN);

    // Another project on the same process opens the hub: it reuses the profile, detects nothing.
    const other = { ...deps, ...(await hostFor(fake.data.service, PROJECT_B, T1)) };
    const b = createExtClient(other);
    const bState = await b.getState();
    expect(bState.profile).toEqual(shared);
    expect(bState.profile_source).toBe('process_default');
    expect(projectsUsing(bState, shared.id).sort()).toEqual([host.projectId, PROJECT_B].sort());
    checkSnapshot((await b.refresh()).data, shared);
    // The first project is told that its profile is shared.
    expect(profileNotice(await createExtClient(deps).getState())?.text).toBe(
      `Uses profile "${shared.name}", shared with 1 other project.`,
    );

    // Changed for all: both projects use the change.
    const hidden = sc.items[0]!.state;
    await b.saveProfile({ ...shared, hidden_states: [hidden] });
    const aAfter = await createExtClient(deps).getState();
    expect(aAfter.profile?.hidden_states).toEqual([hidden]);
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toHaveLength(1);

    // Forked: a copy pinned on the second project only; the process keeps its default.
    const forked = await b.saveProfile({ ...aAfter.profile!, id: '', name: 'Fork', hidden_states: [] });
    expect([forked.profile?.name, forked.profile_source]).toEqual(['Fork', 'pinned']);
    expect(forked.settings?.process_defaults).toEqual({ [T1]: shared.id });
    expect((await createExtClient(deps).getState()).profile?.id).toBe(shared.id);
    expect(projectsUsing(forked, shared.id)).toEqual([host.projectId]);

    // Delete: one in use or a default is refused; one no project uses (written by another page,
    // unknown to this one until it reads the documents again) is deleted.
    for (const id of [forked.profile!.id, shared.id]) {
      expect(((await b.deleteProfile(id).catch((e: unknown) => e)) as AppError).code, id).toBe('invalid_input');
    }
    const spare = { ...shared, id: 'spare', name: 'Spare' };
    fake.data.docs.set(`${PROFILES_COLLECTION}/spare`, { id: 'spare', format: 2, profile: spare, __etag: 1 });
    const deleted = await b.deleteProfile('spare');
    expect(deleted.profiles.map((p) => p.id).sort()).toEqual([forked.profile!.id, shared.id].sort());
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toHaveLength(2);

    // A project saved before #83 has one document holding its profile (here a format-1 profile
    // with the WIQL filter, as 0.3 wrote it) and no project document. A load uses it as it is and
    // writes nothing. The first save moves it: the profile is shared, becomes the default of its
    // process (none yet), keeps its filter, and the old document stays as it was.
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
    const moved = await oldClient.saveProfile(old.profile!);
    const movedId = moved.profile!.id;
    expect(moved.profile).toEqual({ ...detection.profile, id: movedId, process_template_id: T2 });
    expect(moved.settings?.projects[0]?.overlay.wiql_filter).toBe(FILTER_V1);
    expect(moved.settings?.process_defaults[T2]).toBe(movedId);
    expect(fake.data.docs.get(legacyKey)).toEqual(legacy);
    // Moved once: a later load finds the project document and writes no new profile.
    const count = docsIn(fake.data.docs, PROFILES_COLLECTION).length;
    expect((await createExtClient(oldDeps).getState()).profile?.id).toBe(movedId);
    expect(docsIn(fake.data.docs, PROFILES_COLLECTION)).toHaveLength(count);

    // The log comes from the mock's stdout, which may lag the last response: send a marker
    // request and wait until it is logged, so every earlier request is in the log too.
    await fetch(`${baseUrl}${MARKER}`).then((r) => r.arrayBuffer());
    for (let i = 0; i < 100 && !requests.includes(`GET ${MARKER}`); i++) await new Promise((r) => setTimeout(r, 20));
    expect(requests.at(-1)).toBe(`GET ${MARKER}`);
    const sent = requests.slice(0, -1);

    // Read-only: every request is a GET, or a POST to exactly the project's WIQL or batch endpoint.
    const projectRoot = `/${encodeURIComponent(sc.collection)}/${encodeURIComponent(sc.project)}/_apis/wit/`;
    const allowedPosts = [`${projectRoot}wiql`, `${projectRoot}workitemsbatch`];
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.every((r) => !r.includes(MARKER))).toBe(true);
    for (const r of sent) {
      const [method = '', target = ''] = r.split(' ');
      const path = target.split('?')[0];
      expect(method === 'GET' || (method === 'POST' && allowedPosts.includes(path ?? '')), r).toBe(true);
    }
    expect(sent.some((r) => r.startsWith('POST '))).toBe(true);
  }, 60_000);
});
