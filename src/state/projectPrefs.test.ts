import { describe, expect, it } from 'vitest';
import { createProjectMemory, PROJECT_PREFS_KEY, readMemory, type KeyValueStorage } from './projectPrefs';

function fakeStorage(init: Record<string, unknown> = {}): KeyValueStorage & { data: Map<string, string> } {
  const data = new Map(Object.entries(init).map(([k, v]) => [k, JSON.stringify(v)]));
  return {
    data,
    getItem: (k) => data.get(k) ?? null,
    setItem: (k, v) => void data.set(k, v),
  };
}

describe('project memory', () => {
  it('remembers each project apart, and survives a reload', () => {
    const s = fakeStorage();
    const m = createProjectMemory(s);
    expect(m.recall('a')).toEqual({});
    m.remember('a', { view: 'map', filters: { status: 'open' } });
    m.remember('a', { filters: { priority: 2 }, sprint: 'P\\S2' });
    m.remember('b', { view: 'table' });
    m.remember('a', { levels: { card: 'Feature' } });
    const again = createProjectMemory(s);
    expect(again.recall('a')).toEqual({
      view: 'map',
      filters: { status: 'open', priority: 2 },
      sprint: 'P\\S2',
      levels: { card: 'Feature' },
    });
    expect(again.recall('b')).toEqual({ view: 'table' });
    expect(again.takeUpgradeHint()).toBe(false);
  });

  it('keeps the folded groups of each project apart, and starts with none', () => {
    const s = fakeStorage({ 'adomap.view': { collapsed: [null, 7] } });
    const m = createProjectMemory(s);
    expect(m.recall('a').collapsed).toBeUndefined();
    m.remember('a', { view: 'roadmap', collapsed: [null, 7] });
    m.remember('b', { collapsed: [7] });
    m.remember('b', { collapsed: [] });
    m.remember('a', { filters: { status: 'open' } });
    const again = createProjectMemory(s);
    expect(again.recall('a').collapsed).toEqual([null, 7]);
    expect(again.recall('b').collapsed).toEqual([]);
    expect(again.recall('c').collapsed).toBeUndefined();
    expect(readMemory({ collapsed: [1, 'x', null, {}] })).toEqual({ collapsed: [1, null] });
  });

  it('keeps Focus in Waves apart for each project, and undecided until somebody switches it', () => {
    const s = fakeStorage();
    const m = createProjectMemory(s);
    m.remember('a', { view: 'waves' });
    expect(m.recall('a').focus).toBeUndefined();
    m.remember('a', { focus: false });
    m.remember('b', { focus: true });
    m.remember('a', { view: 'table' });
    const again = createProjectMemory(s);
    expect([again.recall('a').focus, again.recall('b').focus]).toEqual([false, true]);
    expect(readMemory({ focus: 'yes' })).toEqual({});
  });

  it('keeps the 0.5 saved view for the first project opened, with a one-time hint', () => {
    const s = fakeStorage({
      'adomap.view': { view: 'roadmap', collapsed: [1] },
      'adomap.mapLevels': { group: 'Epic', card: 'Feature' },
    });
    const m = createProjectMemory(s);
    expect(m.recall('a')).toEqual({ view: 'roadmap', levels: { group: 'Epic', card: 'Feature' } });
    expect(m.recall('b')).toEqual({});
    expect(m.takeUpgradeHint()).toBe(true);
    expect(m.takeUpgradeHint()).toBe(false);
    expect(s.data.has('adomap.view')).toBe(true);
    const again = createProjectMemory(s);
    expect(again.recall('c')).toEqual({});
    expect(again.takeUpgradeHint()).toBe(false);
  });

  it('keeps snoozes per project, replaces them as a whole, and drops what it cannot read', () => {
    const s = fakeStorage();
    const m = createProjectMemory(s);
    const weeks = { kind: 'weeks', until: '2026-02-01T00:00:00Z', changed: null } as const;
    const change = { kind: 'change', until: null, changed: '2026-01-01T00:00:00Z' } as const;
    m.remember('a', { snoozes: { 1: weeks, 2: change } });
    m.remember('a', { view: 'attention' });
    expect(createProjectMemory(s).recall('a').snoozes).toEqual({ 1: weeks, 2: change });
    expect(m.recall('b').snoozes).toBeUndefined();
    m.remember('a', { snoozes: {} });
    expect(m.recall('a')).toEqual({ view: 'attention' });
    expect(readMemory({ snoozes: { x: weeks, 3: { kind: 'forever' }, 4: { kind: 'weeks' }, 5: change } })).toEqual({
      snoozes: { 5: change },
    });
  });

  it('replaces a removed view name only in the project that was opened', () => {
    const s = fakeStorage();
    const m = createProjectMemory(s);
    m.remember('a', { view: 'map', filters: { status: 'open' } });
    m.remember('b', { view: 'map' });
    m.settleView('a');
    m.settleView('never seen');
    const again = createProjectMemory(s);
    expect(again.recall('a')).toEqual({ view: 'roadmap', filters: { status: 'open' } });
    expect(again.recall('b')).toEqual({ view: 'map' });
    expect(again.recall('never seen')).toEqual({});
  });

  it('opens Held up once for a saved Blockers view, then remembers Attention', () => {
    const s = fakeStorage();
    createProjectMemory(s).remember('a', { view: 'blockers' });
    const m = createProjectMemory(s);
    expect(m.recall('a')).toEqual({ view: 'blockers' });
    m.settleView('a');
    expect(createProjectMemory(s).recall('a')).toEqual({ view: 'attention' });
  });

  it('shows no hint for a new user', () => {
    const m = createProjectMemory(fakeStorage());
    expect(m.takeUpgradeHint()).toBe(false);
  });

  it('moves a provisional id to the GUID, never over a memory', () => {
    const m = createProjectMemory(fakeStorage());
    m.remember('local-x', { view: 'waves' });
    m.rename('local-x', 'guid');
    expect(m.recall('guid')).toEqual({ view: 'waves' });
    expect(m.recall('local-x')).toEqual({});
    m.remember('local-y', { view: 'map' });
    m.rename('local-y', 'guid');
    expect(m.recall('guid')).toEqual({ view: 'waves' });
  });

  it('reads a damaged store as empty and drops ill-typed parts', () => {
    const s = fakeStorage();
    s.data.set(PROJECT_PREFS_KEY, '{not json');
    expect(createProjectMemory(s).recall('a')).toEqual({});
    expect(
      readMemory({ view: 'nope', filters: { status: 'x', readyOnly: true }, pace: { overlays: [1, 'scope'] } }),
    ).toEqual({
      filters: { readyOnly: true },
      pace: { overlays: ['scope'] },
    });
  });

  it('works without storage, for the session', () => {
    const m = createProjectMemory(null);
    m.remember('a', { view: 'sprint' });
    expect(m.recall('a')).toEqual({ view: 'sprint' });
  });
});
