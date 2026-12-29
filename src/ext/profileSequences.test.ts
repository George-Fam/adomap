import { expect, it } from 'vitest';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Profile } from '../api/generated/Profile';
import type { SaveScope } from '../api/generated/SaveScope';
import { createExtClient, type ExtClient } from './extClient';
import { PROFILES_COLLECTION, PROJECTS_COLLECTION, SETTINGS_COLLECTION, SETTINGS_DOC_ID } from './profileStore';
import { SERVICE, type IExtensionDataManager } from './sdk';
import { fakeBridge, fakeExtensionData, fakeSdk, HOST, profile } from './testing';

const RUNS = 400;
const STEPS = 25;
const NAMES = ['one', 'two', 'three'];
const PROCESSES: Record<string, string> = { a: 't1', b: 't1', c: 't2', d: '' };

function random(seed: number) {
  let s = seed;
  const next = (n: number): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % n;
  };
  return { next, pick: <T>(list: readonly T[]): T => list[next(list.length)] as T };
}

interface Page {
  id: string;
  client: ExtClient;
  snap: AppSnapshot | null;
}

function world() {
  const data = fakeExtensionData();
  // Runs once, before or after the nth request that follows.
  let hook: { after: number; late: boolean; run: () => Promise<void> } | null = null;
  const service = {
    async getExtensionDataManager(id: string, token: string) {
      const inner = await data.service.getExtensionDataManager(id, token);
      return new Proxy(inner, {
        get: (target, name) => {
          const call = target[name as keyof IExtensionDataManager] as (...args: unknown[]) => Promise<unknown>;
          // `await` asks a promise for `then`: the manager has none.
          if (!call) return undefined;
          return async (...args: unknown[]) => {
            const due = hook && hook.after-- === 0 ? hook : null;
            if (due) hook = null;
            if (due && !due.late) await due.run();
            const answer = await call(...args);
            if (due?.late) await due.run();
            return answer;
          };
        },
      });
    },
  };
  const { sdk } = fakeSdk({ services: { [SERVICE.extensionData]: service } });
  const open = (id: string): Page => ({
    id,
    snap: null,
    client: createExtClient({
      sdk,
      bridge: fakeBridge().bridge,
      host: { ...HOST, projectId: id, projectName: id },
      themeStorage: null,
      cache: null,
      projectProcess: async () => PROCESSES[id] ?? '',
    }),
  });
  // Data of an older version: no process is known, and a pin or a default can name a profile that is gone.
  const seedOld = (pins: Array<string | null>, process_defaults: Record<string, string>) => {
    const put = (collection: string, id: string, fields: object) =>
      data.docs.set(`${collection}/${id}`, { id, ...fields, __etag: 1 });
    for (const id of ['old', 'other']) put(PROFILES_COLLECTION, id, { format: 2, profile: { ...profile(id), id } });
    put(SETTINGS_COLLECTION, SETTINGS_DOC_ID, { default_profile_id: 'old', process_defaults });
    Object.keys(PROCESSES).forEach((id, i) => put(PROJECTS_COLLECTION, id, { name: id, profile_id: pins[i] }));
  };
  const doc = (collection: string, id: unknown) => data.docs.get(`${collection}/${String(id)}`);
  const content = (id: string) => doc(PROFILES_COLLECTION, id)?.profile as Profile | undefined;
  // Written apart from the rules under test.
  const used = (project: string): string | null => {
    const p = doc(PROJECTS_COLLECTION, project);
    const d = doc(SETTINGS_COLLECTION, SETTINGS_DOC_ID);
    const defaults = (d?.process_defaults ?? {}) as Record<string, string>;
    const ids = [p?.profile_id, defaults[String(p?.process_template_id)], d?.default_profile_id];
    return (ids.find((id) => typeof id === 'string' && content(id)) as string | undefined) ?? null;
  };
  const state = () => ({
    used: Object.fromEntries(Object.keys(PROCESSES).map((id) => [id, used(id)])),
    content: Object.fromEntries(
      [...data.docs].flatMap(([k, d]) =>
        k.startsWith(`${PROFILES_COLLECTION}/`) ? [[d.id, (d.profile as Profile).blocked_states[0] ?? 'old']] : [],
      ),
    ) as Record<string, string>,
  });
  return { open, seedOld, state, setHook: (h: typeof hook) => void (hook = h) };
}

it('never changes the profile of another project with a save for one, in any order of steps', async () => {
  // Few names, so that ids come back; the blocked state tells the versions apart.
  const draft = (version: string, name: string): Profile => ({ ...profile(name), blocked_states: [version] });
  const count = { saved: 0, refused: 0, meanwhile: 0, failed: 0 };
  for (let run = 0; run < RUNS; run++) {
    const { next, pick } = random(run);
    const { open, seedOld, state, setHook } = world();
    if (run % 2) {
      const pins = Object.keys(PROCESSES).map(() => pick(['old', null, ...NAMES]));
      seedOld(pins, next(2) ? { t2: pick(NAMES) } : {});
    }
    const pages = ['a', 'a', 'b', 'c', 'd'].map(open);
    for (const page of pages) page.snap = await page.client.getState();
    const log: string[] = [];
    let n = 0;

    const settings = async (page: Page, change: (s: NonNullable<AppSnapshot['settings']>) => object) => {
      const s = page.snap?.settings;
      if (s) page.snap = await page.client.saveSettings({ settings: { ...s, ...change(s) }, token: '' });
    };
    const other = async (page: Page): Promise<void> => {
      const ids = page.snap?.profiles.map((p) => p.id) ?? [];
      const id = ids.length ? pick(ids) : null;
      const what = pick(['load', 'load', 'pin', 'unpin', 'default', 'process default', 'delete', 'process', 'shared']);
      log.push(`${page.id}: ${what} ${id}`);
      if (what === 'load' || !page.snap) page.snap = await page.client.getState();
      else if (what === 'delete') page.snap = await page.client.deleteProfile(id ?? 'none');
      else if (what === 'process' || what === 'shared')
        page.snap = await page.client.saveProfile(draft(`n${n++}`, pick(NAMES)), what as SaveScope);
      else if (what === 'default') await settings(page, () => ({ default_profile_id: id }));
      else if (what === 'process default')
        await settings(page, (s) => ({ process_defaults: id ? { ...s.process_defaults, t1: id } : {} }));
      else
        await settings(page, (s) => ({
          projects: s.projects.map((p) => ({ ...p, profile_id: what === 'pin' ? id : null })),
        }));
    };

    for (let step = 0; step < STEPS; step++) {
      const page = pick(pages);
      if (next(2)) {
        await other(page).catch(() => undefined);
        continue;
      }
      const before = state();
      let during: ReturnType<typeof state> | null = null;
      let failed = false;
      const mode = pick(['alone', 'meanwhile', 'meanwhile', 'fails', 'meanwhile, then no answer']);
      const version = `n${n++}`;
      const name = pick(NAMES);
      log.push(`${page.id}: save ${name} ${version} ${mode}`);
      if (mode !== 'alone')
        setHook({
          after: next(12),
          late: next(2) === 1,
          run: async () => {
            if (mode === 'fails') {
              failed = true;
              throw { status: 500, message: 'Synthetic failure' };
            }
            await other(pick(pages.filter((p) => p !== page))).catch(() => undefined);
            during = state();
            if (mode === 'meanwhile, then no answer')
              setHook({
                after: next(2),
                late: true,
                run: async () => {
                  failed = true;
                  throw { status: 504, message: 'Synthetic lost answer' };
                },
              });
          },
        });
      const ok = await page.client.saveProfile(draft(version, name), 'project').then(
        (snap) => ((page.snap = snap), true),
        () => false,
      );
      setHook(null);
      const after = state();
      const start = (during as ReturnType<typeof state> | null) ?? before;
      const where = `run ${run}\n${log.join('\n')}\n${JSON.stringify({ before, during, after })}`;
      for (const id of Object.keys(PROCESSES)) {
        if (id === page.id && (ok || failed)) continue;
        const now = after.used[id];
        expect(now, where).toBe(start.used[id]);
        if (now) expect([before.content[now], start.content[now]], where).toContain(after.content[now]);
      }
      if (ok && !during) expect(after.content[after.used[page.id] ?? ''], where).toBe(version);
      count[ok ? 'saved' : 'refused']++;
      if (during) count.meanwhile++;
      if (failed) count.failed++;
    }
  }
  expect(Math.min(...Object.values(count))).toBeGreaterThan(100);
}, 60_000);
