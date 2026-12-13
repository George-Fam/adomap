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
import { createExtClient } from './extClient';
import { connectHost, SERVICE, type ExtDocument } from './sdk';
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
  tags: string[];
  points: number | null;
  priority: number | null;
  assignee: string | null;
}
interface ScenarioBacklog {
  rank: number;
  types: string[];
}
interface Scenario {
  collection: string;
  project: string;
  process: { backlogs: { portfolio: ScenarioBacklog[]; requirement: ScenarioBacklog; task: ScenarioBacklog } };
  iterations: { path: string; start: string | null; finish: string | null }[];
  items: ScenarioItem[];
  dependencies: { predecessor: string; successor: string }[];
}
const sc = JSON.parse(scenarioText) as Scenario;
/** The mock gives `items[i]` the id `i + 1`. */
/** A WIQL filter as 0.3 stored it in the profile. The mock ignores filters; the core checks it. */
const FILTER_V1 = "[Synthetic.Field] <> 'x'";
const idOf = new Map(sc.items.map((it, i) => [it.key, i + 1]));

/** Levels top-down: portfolio by rank (highest first), then requirements, then tasks. */
function expectedLevels(): string[][] {
  const b = sc.process.backlogs;
  const portfolio = [...b.portfolio].sort((x, y) => y.rank - x.rank);
  return [...portfolio, b.requirement, b.task].map((l) => l.types);
}

function checkSnapshot(snap: Snapshot, profile: Profile): void {
  expect(snap.warnings).toEqual([]);
  const visible = (it: ScenarioItem) =>
    profile.levels.some((l) => l.types.includes(it.type)) &&
    !profile.hidden_types.includes(it.type) &&
    !profile.hidden_states.includes(it.state);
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
  expect(snap.iterations.map((i) => [i.path, i.start, i.finish])).toEqual(
    sc.iterations.map((i) => [i.path, i.start, i.finish]),
  );
  const pairs = (ds: { predecessor: number; successor: number }[]) =>
    ds.map((d) => `${d.predecessor}>${d.successor}`).sort();
  expect(pairs(snap.dependencies)).toEqual(
    pairs(sc.dependencies.map((d) => ({ predecessor: idOf.get(d.predecessor)!, successor: idOf.get(d.successor)! }))),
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

    const child = node.spawn(MOCK_BIN!, ['--bearer', TOKEN, '--print-requests', '--port', '0'], {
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

  it('detects, saves (validated), refreshes, and sends only allowed requests', async () => {
    const fake = fakeSdk({
      project: { id: '00000000-0000-4000-8000-0000000000e2', name: sc.project },
      services: {
        [SERVICE.location]: { getResourceAreaLocation: async () => `${baseUrl}/${encodeURIComponent(sc.collection)}` },
      },
    });
    const host = await connectHost(fake.sdk);
    const deps = { sdk: fake.sdk, bridge, host, themeStorage: null, pageProtocol: 'http:' };
    const client = createExtClient(deps);

    const state = await client.getState();
    expect(state.profile).toBeNull();
    expect(state.settings?.connection).toMatchObject({ server_url: baseUrl, collection: sc.collection });
    expect(state.settings?.projects.map((p) => p.name)).toEqual([sc.project]);

    const detection = await client.detectProfile();
    expect(detection.profile.levels.map((l) => l.types)).toEqual(expectedLevels());

    // The core rule refuses a profile without levels; nothing is written.
    const refused = (await client
      .saveProfile({ ...detection.profile, levels: [] })
      .catch((e: unknown) => e)) as AppError;
    expect(refused.code).toBe('invalid_input');
    expect(fake.data.docs.size).toBe(0);

    await client.saveProfile(detection.profile);
    expect(fake.data.docs.size).toBe(1);
    expect(client.profileMeta()?.saved_by).toBe('Test User');

    // A new page load reads the shared profile back from extension data, then refreshes.
    const reloaded = createExtClient(deps);
    const loaded = await reloaded.getState();
    expect(loaded.profile).toEqual(detection.profile);
    const refreshed = await reloaded.refresh();
    expect(refreshed.data.items.length).toBeGreaterThan(0);
    checkSnapshot(refreshed.data, detection.profile);
    expect(JSON.stringify(refreshed)).not.toContain(TOKEN);

    // A document saved by 0.3: a format-1 profile holding the WIQL filter, and no overlay. It is
    // read in the new shape and refreshes; the next save writes the new shape.
    const [key, saved] = [...fake.data.docs][0]!;
    const v1: Record<string, unknown> = { ...detection.profile, format: 1, wiql_filter: FILTER_V1 };
    delete v1.id;
    delete v1.process_template_id;
    const doc03: ExtDocument & { __etag: number } = { ...saved, profile: v1 };
    delete doc03.format;
    delete doc03.overlay;
    fake.data.docs.set(key, doc03);
    const old = createExtClient(deps);
    const fromOld = await old.getState();
    expect(fromOld.profile).toEqual(detection.profile);
    expect(fromOld.settings?.projects[0]?.overlay.wiql_filter).toBe(FILTER_V1);
    checkSnapshot((await old.refresh()).data, detection.profile);
    await old.saveProfile(fromOld.profile!);
    const rewritten = fake.data.docs.get(key)!;
    expect([rewritten.format, (rewritten.profile as Profile).format]).toEqual([2, 2]);
    expect(rewritten.overlay).toMatchObject({ wiql_filter: FILTER_V1 });
    expect(rewritten.profile).not.toHaveProperty('wiql_filter');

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
