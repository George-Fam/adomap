import { describe, expect, it } from 'vitest';
import bothWays from '../../crates/adomap-core/testdata/process-both-ways.json';
import shared from '../../crates/adomap-core/testdata/process-diff.json';
import xml from '../../crates/adomap-core/testdata/xml-project.json';
import type { ProcessShape } from '../api/generated/ProcessShape';
import type { ProcessType } from '../api/generated/ProcessType';
import type { Profile } from '../api/generated/Profile';
import { compareProcess, reviewedStart, type ProcessComparison, type ProcessDifference } from './processDiff';

interface Case {
  name: string;
  start?: object | null;
  process?: object;
  profile?: object;
  expected?: Partial<ProcessComparison>;
  then?: string[];
}

const { base } = shared;

function sides(c: Case, turn: (list: unknown[]) => unknown[] = (list) => list) {
  // As from the server or a file: a part that was not read is not there.
  const shape = (parts: object = {}): ProcessShape => {
    const all = Object.entries({ ...base.shape, ...parts }).filter(([, v]) => v !== null);
    return Object.fromEntries(all.map(([k, v]) => [k, Array.isArray(v) ? turn(v) : v])) as unknown as ProcessShape;
  };
  const profile = { ...base.profile, ...c.profile } as unknown as Profile;
  if (c.start !== null) profile.starting_point = shape(c.start);
  return { now: shape(c.process), profile };
}

const asked = (r: ProcessComparison): string[] => [
  ...r.differences.filter((d) => d.kind !== 'removed').map((d) => d.key),
  ...(r.leftOut ? [r.leftOut.key] : []),
];

describe('process differences', () => {
  it.each((shared.cases as Case[]).map((c) => [c.name, c] as const))('%s', (_, c) => {
    const { now, profile } = sides(c);
    const found = compareProcess(now, profile);
    expect(found).toEqual({ differences: [], leftOut: null, ...c.expected });
    expect(new Set(found.differences.map((d) => d.key)).size).toBe(found.differences.length);

    // The order in which the server lists things decides nothing.
    const turned = sides(c, (list) => [...list].reverse());
    expect(asked(compareProcess(turned.now, turned.profile))).toEqual(asked(found));

    const review = (p: Profile, open?: Set<string>) => ({ ...p, starting_point: reviewedStart(now, p, open) });
    const then = c.then ?? [];
    expect(asked(compareProcess(now, review(profile)))).toEqual(then);
    expect(asked(compareProcess(now, review(review(profile))))).toEqual([]);
    // An old profile stays old while its line is open.
    if (found.leftOut) expect(reviewedStart(now, profile, new Set(asked(found)))).toBeUndefined();
  });

  it.each(bothWays.cases)('asks nothing when a process is read directly after a detection: $name', (c) => {
    const now = c.read as ProcessShape;
    const profile = c.detected as unknown as Profile;
    // A level that the team hides is not in its profile.
    expect(asked(compareProcess(now, profile))).toEqual([]);
    const levels = profile.starting_point?.levels ?? [];
    expect(compareProcess(now, { ...profile, levels })).toEqual({ differences: [], leftOut: null });
  });

  it('finds what an administrator changed in one project with the XML process model', () => {
    const { before, after } = xml.shapes as unknown as Record<'before' | 'after', ProcessShape>;
    const removed = { name: 'Removed', category: 'removed' };
    // The profile has the states without a known category too.
    const types = before.types.map((t) => ({ ...t, states: [...t.states, removed] }));
    const profile = { ...base.profile, types, levels: before.levels, starting_point: before } as unknown as Profile;
    expect(asked(compareProcess(before, profile))).toEqual([]);
    expect(asked(compareProcess(after, profile))).toEqual([
      '["type","errand","new"]',
      '["state","user story","checking","new"]',
    ]);
  });

  it('offers later what a review could not offer', () => {
    const c = shared.cases.find((x) => x.name.startsWith('a type the profile hides')) as Case;
    const { now, profile } = sides(c);
    const shown: Profile = { ...profile, starting_point: reviewedStart(now, profile), hidden_types: [] };
    expect(asked(compareProcess(now, shown))).toEqual([
      '["level","spikes","new"]',
      '["type","epic","gone"]',
      '["type","spike","new"]',
      '["state","story","doing","new"]',
    ]);
  });

  it('offers a move after a time in which the levels listed no types', () => {
    const { now, profile } = sides({ name: '' });
    const unknown = { ...now, levels: now.levels?.map((l) => ({ ...l, types: [] })) };
    const reviewed: Profile = { ...profile, starting_point: reviewedStart(unknown, profile) };
    const moved = now.levels?.map((l) => ({ ...l, types: l.name === 'Tasks' ? ['Story', 'Task'] : [] }));
    expect(asked(compareProcess({ ...now, levels: moved }, reviewed))).toEqual(['["type","story","to","tasks"]']);
  });

  it('settles one of two gone levels with the same name', () => {
    const { now, profile } = sides(shared.cases.find((x) => x.name.startsWith('two gone levels')) as Case);
    for (const key of asked(compareProcess(now, profile))) {
      const reviewed: Profile = { ...profile, starting_point: reviewedStart(now, profile, new Set([key])) };
      expect(asked(compareProcess(now, reviewed))).toEqual([key]);
    }
  });

  it('stays quiet about a removed link type or blocked flag that is out of use for a while', () => {
    const c = shared.cases.find((x) => x.name.startsWith('gone: a type')) as Case;
    const { now, profile } = sides({ ...c, profile: { links: { parent: '', dependencies: [] } } });
    const reviewed: Profile = { ...profile, starting_point: reviewedStart(now, profile) };
    const again = compareProcess(sides({ ...c, process: c.start as object }).now, reviewed).differences;
    const kinds = again.filter((d) => d.part === 'link' || d.name === 'blocked_flag').map((d) => d.kind);
    expect(kinds).toEqual(['removed', 'removed']);
  });

  it('brings back the open lines, with a move the levels it needs and the other way round, and no settled line', () => {
    let seed = 1;
    let ids = 0;
    const is = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
    const chance = (p: number) => {
      seed = (seed * 48271) % 2147483647;
      return seed / 2147483647 < p;
    };
    const pick = <T>(list: readonly T[]): T => list.find((_, i) => chance(1 / (list.length - i))) ?? list[0]!;
    const categories = ['proposed', 'in_progress', 'completed'] as const;
    const states = () =>
      ['New', 'Open', 'Done']
        .filter(() => chance(0.6))
        .map((name) => ({ name, category: pick(categories), ...(chance(0.05) ? { hidden: true } : {}) }));
    const change = (from: ProcessShape, byPerson = false): ProcessShape => {
      const types = ['Epic', 'Story', 'Task', 'Bug', 'Spike'].flatMap((name): ProcessType[] => {
        const old = from.types.find((t) => is(t.name, name));
        if (chance(0.7)) return old ? [old] : [];
        return chance(0.4)
          ? []
          : [{ name: chance(0.9) ? name : name.toUpperCase(), states: chance(0.9) ? states() : [] }];
      });
      const old = from.levels ?? [];
      const levels = old.filter(() => chance(0.85)).map((l) => ({ ...l, types: [...l.types] }));
      const free = (byPerson ? ['Mine', 'Own', 'Big'] : ['Work', 'Plans', 'Goals', 'Extra']).filter(
        (name) => !old.some((l) => l.name === name),
      );
      for (const l of levels) if (chance(0.15)) l.name = free.pop() ?? l.name;
      // The server gives each level an id; a person adds a level without one.
      for (let k = 0; k < 2; k++) {
        const name = chance(0.25) && free.pop();
        if (name) levels.push({ name, types: [], ...(byPerson ? {} : { id: `New.${ids++}` }) });
      }
      for (const t of types) {
        if (levels.length === 0 || (old.some((l) => l.types.some((x) => is(x, t.name))) && chance(0.7))) continue;
        for (const l of levels) l.types = l.types.filter((x) => !is(x, t.name));
        if (chance(0.8)) pick(levels).types.push(t.name);
      }
      const listed = (x: string) => byPerson || types.some((t) => is(t.name, x));
      for (const l of levels) l.types = l.types.filter(listed);
      if (!byPerson && chance(0.1)) for (const l of levels) l.types = [];
      const dependencies = ['Dep', 'Gate']
        .filter(() => chance(0.6))
        .map((n) => ({ forward: `${n}.Next`, reverse: `${n}.Prev` }));
      const names = ['points', 'closed_date', 'blocked_flag'].filter(() => chance(0.7));
      return { types, levels, dependencies, fields: Object.fromEntries(names.map((k) => [k, pick(['Ex.A', 'Ex.B'])])) };
    };
    const { types, levels } = base.shape as unknown as ProcessShape;

    const isMove = (d: ProcessDifference) => d.part === 'type' && (d.kind === 'changed' || d.kind === 'conflict');
    const isOn = (d: ProcessDifference, l: ProcessDifference) =>
      isMove(d) &&
      l.part === 'level' &&
      ((l.kind === 'gone' && l.name === d.start) || (l.kind === 'new' && l.name === d.process));
    let lines = 0;
    let ways = 0;
    let twoSides = 0;
    for (let n = 0; n < 5000; n++) {
      const start = change({ types, levels });
      const now = change(start);
      const parts = ['levels', 'dependencies', 'fields'] as const;
      const { fields, dependencies, ...mine } = change(start, true);
      const external = chance(0.2) ? ['Task'] : [];
      const seen = { ...now };
      if (chance(0.2)) seen[pick(parts)] = undefined;
      // Read without a project: other level ids, no links and fields, no types that nothing uses. Only
      // the names tell the levels apart then, so here each name stands for one level.
      const both = [...(start.levels ?? []), ...(now.levels ?? [])];
      if (chance(0.4) && both.every((a) => both.every((b) => (a.id === b.id) === (a.name === b.name)))) {
        seen.levels = now.levels?.map((l) => ({ ...l, id: `Other.${l.id}` }));
        const used = [now, mine].flatMap((x) => x.levels?.flatMap((l) => l.types) ?? []).concat(external);
        seen.types = now.types.filter((t) => used.some((x) => is(x, t.name)));
        ways++;
        delete seen.dependencies;
        delete seen.fields;
      }
      const all = !chance(0.1);
      if (!all) start[pick(parts)] = undefined;
      const profile = {
        ...base.profile,
        ...mine,
        links: { parent: '', dependencies },
        fields,
        hidden_types: chance(0.2) ? ['Story'] : [],
        dependency_types: external,
        declined_fields: chance(0.2) ? ['points'] : [],
        starting_point: start,
      } as unknown as Profile;
      const why = () => JSON.stringify({ start, seen, now, profile, open: [...open] });
      const found = compareProcess(seen, profile).differences;
      const open = new Set(asked({ differences: found, leftOut: null }).filter(() => chance(0.4)));
      // A level that is new or gone comes back with the open move of a type, and a move with the open
      // new level it goes to, also when they were settled.
      const chosen = new Set(open);
      for (const l of found) if (found.some((d) => open.has(d.key) && isOn(d, l))) open.add(l.key);
      for (const d of found) if (found.some((l) => l.kind === 'new' && open.has(l.key) && isOn(d, l))) open.add(d.key);
      const settled = new Set(asked({ differences: found, leftOut: null }).filter((k) => !open.has(k)));

      // Exactly these lines, unless the starting point misses a part (`all` is false): what the review
      // could not offer may come too, so then only the open and the settled lines are checked.
      const check = (shape: ProcessShape, after: Profile, expected: string[]) => {
        const again = compareProcess(shape, after).differences;
        const keys = asked({ differences: again, leftOut: null });
        expect(new Set(again.map((d) => d.key)).size, why()).toBe(again.length);
        const wrong = keys.filter((k) => settled.has(k));
        expect(wrong, why()).toEqual([]);
        expect(all ? keys : keys.filter((k) => expected.includes(k)), why()).toEqual(expected);
      };
      const review = (p: Profile) => ({ ...p, starting_point: reviewedStart(seen, p, chosen) });
      const once = review(profile);
      const comes = found.filter((d) => open.has(d.key)).map((d) => d.key);
      check(seen, once, comes);
      check(seen, review(once), comes);

      // Then a person shows and places every type again, and every part is read: what comes is what
      // would have come without the review, less what the review settled.
      const more = (p: Profile): Profile => ({
        ...p,
        hidden_types: [],
        types: p.types.map((t) =>
          t.states.length > 0 ? t : { ...t, states: [{ name: 'New', category: 'proposed', color: '' }] },
        ),
        levels: p.levels.map((l) => {
          const place = start.levels?.find((x) => x.id === l.id);
          const off = place?.types.filter((t) => !p.levels.some((x) => x.types.some((y) => is(t, y)))) ?? [];
          return { ...l, types: [...l.types, ...off] };
        }),
      });
      // A move is not asked about either once its new level is settled.
      const levelDone = (d: ProcessDifference) =>
        found.some((l) => l.kind === 'new' && settled.has(l.key) && isOn(d, l));
      const later = compareProcess(now, more(profile)).differences.filter((d) => !levelDone(d));
      const left = asked({ differences: later, leftOut: null }).filter((k) => !settled.has(k));
      check(now, more(once), left);
      lines += found.length;
      twoSides += found.filter((d) => d.kind === 'conflict' && !d.start).length;
    }
    expect(lines).toBeGreaterThan(5000);
    expect(ways).toBeGreaterThan(500);
    expect(twoSides).toBeGreaterThan(500);
  });
});
