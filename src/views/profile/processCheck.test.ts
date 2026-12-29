import { describe, expect, it, vi } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/process-diff.json';
import { appError, type Client } from '../../api/client';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Detection } from '../../api/generated/Detection';
import type { ProcessShape } from '../../api/generated/ProcessShape';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import { DEFAULT_SETTINGS, projectEntry } from '../../domain/settings';
import { createStore } from '../../state/store';
import { createProcessCheck } from './processCheck';

const shape = shared.base.shape as unknown as ProcessShape;
const mine = {
  ...shared.base.profile,
  types: shape.types.map((t) => ({ ...t, color: '' })),
  starting_point: shape,
} as unknown as Profile;
const withStates = (...names: string[]): ProcessShape => ({
  ...shape,
  types: shape.types.map((t) =>
    t.name === 'Epic'
      ? { ...t, states: [...t.states, ...names.map((name) => ({ name, category: 'proposed' as const }))] }
      : t,
  ),
});
const data = { items: [] } as unknown as Snapshot;

function snapOf(profile: Profile, process = 't1', role: AppSnapshot['profile_role'] = 'process'): AppSnapshot {
  const project = { ...projectEntry('a', 'Atlas'), process_template_id: process };
  return {
    settings: { ...DEFAULT_SETTINGS, projects: [project], active_project: 'a' },
    has_token: true,
    profile,
    profile_source: 'process_default',
    profile_role: role,
    profiles: [{ id: 'p', name: 'P', process_template_id: 't1', projects: ['a'], current: { profile } }],
    data,
    fetched_at: 1,
    warnings: [],
  };
}

function setup() {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (k: string) => kept.get(k) ?? null,
    setItem: (k: string, v: string) => void kept.set(k, v),
  };
  const host = { snap: snapOf(mine), now: withStates('Testing', 'Parked'), day: '2026-1-1' };
  const api = {
    getState: vi.fn(async () => host.snap),
    refresh: vi.fn(async () => ({ data, fetched_at: 2, profile: null, notice: null })),
    checkProcess: vi.fn(
      async () =>
        ({
          profile: { ...mine, starting_point: host.now },
          server_fields: [],
          link_names: { 'Ex.Dep.Next': 'Next' },
        }) as unknown as Detection,
    ),
    saveProfile: vi.fn(async (profile: Profile, ..._: unknown[]) => (host.snap = snapOf(profile))),
  };
  const open = async () => {
    const store = createStore(api as unknown as Client);
    const check = createProcessCheck(store, storage, () => host.day);
    await store.load();
    const refresh = async () => {
      await store.refresh();
      await new Promise((done) => setTimeout(done));
    };
    const names = () => check.questions()?.list.map((q) => (q.kind === 'line' ? q.line.differences[0].name : q.kind));
    return { store, check, refresh, names };
  };
  return { host, api, open, kept };
}

describe('the daily check', () => {
  it('runs once a day after a refresh, and shows the last answer in between', async () => {
    const { host, api, open } = setup();
    const a = await open();
    expect(api.checkProcess).not.toHaveBeenCalled();
    await a.refresh();
    await a.refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(1);
    expect(a.names()).toEqual(['Parked', 'Testing']);
    expect(a.check.questions()).toBe(a.check.questions());
    // Another window, or the next start.
    const b = await open();
    expect(b.names()).toEqual(['Parked', 'Testing']);
    expect(b.check.questions()?.review.linkNames).toEqual({ 'Ex.Dep.Next': 'Next' });
    await b.refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(1);

    // A failure is quiet, counts for the day and keeps the last answer.
    host.day = '2026-1-2';
    api.checkProcess.mockRejectedValueOnce(appError('server', 'synthetic'));
    await a.refresh();
    await a.refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(2);
    expect([a.names(), a.store.get().error]).toEqual([['Parked', 'Testing'], null]);
    host.day = '2026-1-3';
    host.now = shape;
    await a.refresh();
    expect(a.names()).toBeUndefined();
  });

  it('does not make the refresh wait', async () => {
    const { api, open } = setup();
    api.checkProcess.mockReturnValue(new Promise(() => undefined));
    const { store } = await open();
    expect(await store.refresh()).toBe(true);
    expect(store.get().busy).toBe(false);
  });

  it('checks again after a move, and not without a profile of the process', async () => {
    const { host, api, open } = setup();
    const { store, refresh, names } = await open();
    await refresh();
    host.snap = snapOf(mine, 't2');
    await store.load();
    expect(names()).toBeUndefined();
    await refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(2);
    host.snap = snapOf(mine, 't3', 'fallback');
    await store.load();
    await refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(2);
  });

  it('keeps "later" for this person, and an answer for all', async () => {
    const { host, api, open } = setup();
    const { check, refresh, names } = await open();
    await refresh();
    const heard = vi.fn();
    check.subscribe(heard);
    const [parked, testing] = check.questions()!.list;
    check.later([parked!]);
    expect([names(), heard.mock.calls.length]).toEqual([['Testing'], 1]);
    expect(api.saveProfile).not.toHaveBeenCalled();

    expect(await check.save(new Map([[testing!.key, true]]))).toBe('saved');
    const [saved, ...rest] = api.saveProfile.mock.calls[0]!;
    expect(rest).toEqual(['process', undefined, 'a', 't1']);
    const states = saved.starting_point!.types.find((t) => t.name === 'Epic')!.states.map((s) => s.name);
    // Another person is still asked about the other one.
    expect([states.includes('Testing'), states.includes('Parked')]).toEqual([true, false]);
    expect(names()).toBeUndefined();
    await refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(1);
    host.now = withStates('Testing', 'Parked', 'Later');
    host.day = '2026-1-2';
    await refresh();
    expect(names()).toEqual(['Later']);
  });

  it('checks once more when somebody else changed the starting point, and does not use the old answer', async () => {
    const { host, api, open } = setup();
    const { store, check, refresh, names } = await open();
    await refresh();
    const [question] = check.questions()!.list;
    // The other person saw a newer process, and answered for Testing.
    host.now = withStates('Testing', 'Parked', 'Newer');
    host.snap = snapOf({ ...mine, starting_point: withStates('Testing') });
    await store.load();
    expect(names()).toBeUndefined();
    expect(await check.save(new Map([[question!.key, true]]))).toBe('refused');
    // One try for each starting point, also when it fails.
    api.checkProcess.mockRejectedValueOnce(appError('server', 'synthetic'));
    await refresh();
    await refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(2);
    expect(names()).toBeUndefined();
    host.snap = snapOf({ ...mine, starting_point: withStates('Testing', 'Parked') });
    await store.load();
    await refresh();
    await refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(3);
    expect(names()).toEqual(['Newer']);
  });

  it('does not check in turns when two windows show different starting points', async () => {
    const { host, api, open } = setup();
    const a = await open();
    await a.refresh();
    host.snap = snapOf({ ...mine, starting_point: withStates('Testing') });
    const b = await open();
    for (const { refresh } of [b, a, b, a]) await refresh();
    expect(api.checkProcess).toHaveBeenCalledTimes(2);
    expect([a.names(), b.names()]).toEqual([['Parked', 'Testing'], ['Parked']]);
  });

  it('renews the questions after a refused save, and says when they are not known', async () => {
    const { host, api, open } = setup();
    const { check, refresh, names } = await open();
    await refresh();
    const [, testing] = check.questions()!.list;
    expect(await check.renew()).toBe(true);
    expect(api.checkProcess).toHaveBeenCalledTimes(1);

    api.saveProfile.mockImplementationOnce(async () => {
      host.snap = snapOf({ ...mine, starting_point: withStates('Testing') });
      throw appError('storage', 'changed');
    });
    expect(await check.save(new Map([[testing!.key, true]]))).toBe('refused');
    api.checkProcess.mockRejectedValueOnce(appError('server', 'synthetic'));
    expect([await check.renew(), names()]).toEqual([false, undefined]);
    // The person tries again.
    expect([await check.renew(), names()]).toEqual([true, ['Parked']]);
    expect(api.checkProcess).toHaveBeenCalledTimes(3);
  });

  it('keeps with the answer that other projects of the process can differ', async () => {
    const { host, api, open } = setup();
    host.snap = { ...host.snap, profiles: host.snap.profiles.map((p) => ({ ...p, projects: ['a', 'b'] })) };
    host.now = { ...shape, types: shape.types.map((t) => ({ ...t, states: t.states.slice(0, 1) })) };
    const found = await api.checkProcess();
    api.checkProcess.mockResolvedValue({ ...found, process_per_project: true });
    const { refresh, names } = await open();
    await refresh();
    expect(names()).toBeUndefined();
    host.now = withStates('Testing');
    host.day = '2026-1-2';
    api.checkProcess.mockResolvedValue({
      ...found,
      profile: { ...mine, starting_point: host.now },
      process_per_project: true,
    });
    await refresh();
    expect((await open()).check.questions()?.additions).toBe(true);
  });
});
