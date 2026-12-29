import { FluentProvider } from '@fluentui/react-components';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/process-diff.json';
import type { ProcessShape } from '../../api/generated/ProcessShape';
import type { Profile } from '../../api/generated/Profile';
import { compareProcess, type ProcessDifference } from '../../domain/processDiff';
import { randomProcesses } from '../../testing/processes';
import { applyReview, linkName, reviewDetected, tick, tickedAtFirst, type Review } from './detectAgain';
import { DetectReview } from './detectReview';

const { base } = shared;
const FIELDS = Object.values(base.profile.fields).filter((f): f is string => typeof f === 'string');
const state = (name: string, category = 'in_progress') => ({ name, category });

function profileOf(process: object, own: object = {}): Profile {
  const { types, ...rest } = { ...base.profile, ...own };
  const coloured = types.map((t) => ({
    ...t,
    color: 'aa',
    states: t.states.map(({ name, category }) => ({ name, category, color: 'aa' })),
  }));
  return { ...rest, types: coloured, starting_point: process } as unknown as Profile;
}

// As the server answers: the profile has every type of the process, on the levels it has there.
function detectedOf(changes: object = {}) {
  const now = { ...base.shape, ...changes };
  const fields = { ...base.profile.fields, ...now.fields };
  return { profile: profileOf(now, { types: now.types, levels: now.levels, fields }), server_fields: [] as string[] };
}

const lineOf = (r: Review, part: string, name: string) => {
  const line = r.lines.find((l) => l.differences[0].part === part && l.differences[0].name === name);
  if (!line) throw new Error(`no line for ${part} ${name}`);
  return line;
};
const groupsOf = (r: Review) => r.lines.map((l) => [l.group, l.differences[0].part, l.differences[0].name]);
const first = (r: Review) => tickedAtFirst(r.lines);
const asked = (now: ProcessShape, p: Profile) =>
  compareProcess(now, p).differences.filter((d) => d.kind !== 'removed' && !(d.part === 'type' && !d.process));

const { types, levels } = base.shape;
const changed = {
  types: [
    { name: 'Epic', states: [state('New', 'proposed'), state('Testing'), state('Done', 'completed')] },
    { name: 'Story', states: [state('New', 'in_progress'), state('Testing'), state('Done', 'completed')] },
    { name: 'Goal', states: [state('Open')] },
    { name: 'Theme', states: [state('Open')] },
    { name: 'Idea', states: [state('Open')] },
    { name: 'Hidden system type', states: [state('Open')] },
    types[3],
  ],
  levels: [
    { name: 'Goals', types: ['Goal'], id: 'Ex.Goals' },
    { ...levels[0], name: 'Big things' },
    { name: 'Themes', types: ['Theme'], id: 'Ex.Themes' },
    { name: 'Stories', types: ['Story', 'Idea'], id: 'Ex.Stories' },
  ],
};

describe('detecting again', () => {
  it('has the names of link types, and the reference name for one without a name', () => {
    const link = { forward: 'Ex.Gate.Next', reverse: 'Ex.Gate.Prev' };
    const detected = detectedOf({ dependencies: [link] });
    const review = reviewDetected({ ...detected, link_names: { [link.forward]: 'Opens' } }, profileOf(base.shape));
    const [d] = lineOf(review, 'link', link.forward).differences;
    expect([linkName(review, d.name), linkName(review, d.process ?? '')]).toEqual(['Opens', link.reverse]);
    // Only for the text.
    expect(JSON.stringify(applyReview(review, first(review)))).not.toContain('Opens');
    expect(linkName(reviewDetected(detected, profileOf(base.shape)), link.forward)).toBe(link.forward);
  });

  it.each(
    shared.cases.map((c) => [c.name, c as { start?: object | null; process?: object; profile?: object }] as const),
  )('asks nothing twice, whatever is picked: %s', (_, c) => {
    const part = (o?: object | null) =>
      Object.fromEntries(Object.entries({ ...base.shape, ...o }).filter(([, v]) => v !== null));
    const mine = profileOf(part(c.start), c.profile);
    if (c.start === null) delete mine.starting_point;
    const now = part(c.process) as unknown as ProcessShape;
    const detected = { profile: { ...detectedOf(now).profile, starting_point: now } };
    const review = reviewDetected(detected, mine, []);
    const none = applyReview(review, new Set());
    const all = applyReview(review, new Set(review.lines.map((l) => l.key)));
    // What was not shown, such as a move to a level that is back, or could not be picked still comes.
    const shown = new Set(review.lines.flatMap((l) => l.differences.map((d) => d.key)));
    for (const p of [none, all])
      expect(asked(now, p).filter((d) => shown.has(d.key) && !review.open.includes(d.key))).toEqual([]);
    const plain = (p: Profile) => p.levels.map((l) => [l.name, l.types]);
    expect(plain(none)).toEqual(plain(mine));
    expect(none.links).toEqual(mine.links);
  });

  it('offers new levels in their place with their types, and keeps the changes of a person', () => {
    const own = [{ ...levels[0], name: 'Mine' }, levels[1], { ...levels[2], types: ['Task', 'Bug'] }];
    const mine = profileOf(base.shape, { levels: own, blocked_states: ['Done'] });
    const items = [
      { item_type: 'Task', state: 'New' },
      { item_type: 'Task', state: 'Done' },
    ];
    const review = reviewDetected(detectedOf(changed), mine, items);
    expect(groupsOf(review)).toEqual([
      ['conflict', 'level', 'Big things'],
      ['new', 'level', 'Goals'],
      ['gone', 'level', 'Tasks'],
      ['new', 'level', 'Themes'],
      ['new', 'type', 'Idea'],
      ['gone', 'type', 'Task'],
      ['new', 'state', 'Testing'],
      ['changed', 'state', 'New'],
    ]);
    expect(lineOf(review, 'type', 'Task')).toMatchObject({ uses: 2, blocked: { by: 'items' } });
    expect(lineOf(review, 'level', 'Tasks').blocked).toEqual({ by: 'types', types: ['Bug'] });

    const next = applyReview(review, first(review));
    expect(next.levels.map((l) => [l.name, l.types, l.id])).toEqual([
      ['Goals', ['Goal'], 'Ex.Goals'],
      ['Mine', ['Epic'], 'Ex.Epics'],
      ['Themes', ['Theme'], 'Ex.Themes'],
      ['Stories', ['Story', 'Idea'], 'Ex.Stories'],
      ['Tasks', ['Task', 'Bug'], 'Ex.Tasks'],
    ]);
    const story = next.types.find((t) => t.name === 'Story')?.states;
    expect(story?.map((s) => `${s.name}:${s.category}`)).toEqual([
      'New:in_progress',
      'Done:completed',
      'Testing:in_progress',
    ]);
    expect(next.types.map((t) => t.name)).toContain('Hidden system type');
    expect(next.blocked_states).toEqual(['Done']);
    // What items use is asked again, and can be removed once none does.
    const later = reviewDetected(detectedOf(changed), next, []);
    expect(groupsOf(later).filter(([group]) => group !== 'removed')).toEqual([
      ['gone', 'level', 'Tasks'],
      ['gone', 'type', 'Task'],
    ]);
    const cleared = applyReview(later, new Set(later.lines.map((l) => l.key)));
    expect(cleared.levels.at(-1)).toMatchObject({ name: 'Tasks', types: ['Bug'] });
    expect(cleared.types.map((t) => t.name)).not.toContain('Task');
  });

  it('brings back what a person removed only when it is picked', () => {
    const links = { parent: 'Ex.Parent', dependencies: [] };
    const review = reviewDetected(detectedOf(), profileOf(base.shape, { levels: levels.slice(0, 2), links }));
    expect(groupsOf(review)).toEqual([
      ['removed', 'level', 'Tasks'],
      ['removed', 'link', 'Ex.Dep.Next'],
    ]);
    expect(first(review).size).toBe(0);
    const back = applyReview(review, new Set(review.lines.map((l) => l.key)));
    expect(back.levels).toEqual(levels);
    expect(back.links.dependencies).toEqual(base.shape.dependencies);
  });

  it('lists what an old profile lacks, ticks nothing, and recognises a later rename', () => {
    const own = [
      { name: 'Mine', types: ['Epic'] },
      { name: 'Stories', types: ['Story', 'Bug', 'Legacy'] },
    ];
    const old = profileOf({}, { levels: own, fields: { ...base.profile.fields, points: 'Ex.Lost', priority: null } });
    delete old.starting_point;
    const detected = { ...detectedOf(), server_fields: FIELDS };
    const review = reviewDetected(detected, old, []);
    expect(groupsOf(review)).toEqual([
      ['unknown', 'level', 'Tasks'],
      ['gone', 'type', 'Legacy'],
      ['unknown', 'field', 'priority'],
      ['conflict', 'field', 'points'],
    ]);
    expect(first(review).size).toBe(0);
    const next = applyReview(review, first(review));
    expect(next.levels.map((l) => [l.name, l.id])).toEqual([
      ['Mine', 'Ex.Epics'],
      ['Stories', 'Ex.Stories'],
    ]);
    // Not asked twice about the points field either.
    const renamed = [levels[0], { ...levels[1], name: 'Requirements' }, levels[2]];
    const later = reviewDetected({ ...detectedOf({ levels: renamed }), server_fields: FIELDS }, next, []);
    expect(groupsOf(later).filter(([group]) => group !== 'removed')).toEqual([['changed', 'level', 'Requirements']]);
    expect(applyReview(later, first(later)).levels[1]).toMatchObject({ name: 'Requirements', types: own[1]?.types });
  });

  it('applies exactly the ticked lines, for generated processes, profiles and ticks', () => {
    const { chance, pick, change, is } = randomProcesses();
    const both = { New: 'Mine', Open: 'Open', Done: 'Done' };
    let applied = 0;
    for (let n = 0; n < 4000; n++) {
      const start = change(base.shape as unknown as ProcessShape);
      const now = change(start);
      if (chance(0.15))
        for (const l of now.levels ?? []) if (chance(0.5)) l.name = pick([l, ...(start.levels ?? [])]).name;
      const { dependencies, ...own } = change(start, true);
      const lists = { hidden_types: ['Story'], dependency_types: ['Task'], blocked_states: ['Open', 'New'] };
      const mine = profileOf(start, {
        ...own,
        links: { parent: 'Ex.Parent', dependencies },
        ...(chance(0.3) ? lists : {}),
      });
      mine.fields = { ...base.profile.fields, ...own.fields } as Profile['fields'];
      // An older version saves neither the starting point nor the ids.
      if (chance(0.2)) {
        delete mine.starting_point;
        for (const l of mine.levels) delete l.id;
      }
      const items = Object.keys(both).map((s) => ({ item_type: pick(['Epic', 'Story', 'Task', 'Bug']), state: s }));
      const detected = { ...detectedOf(now), server_fields: chance(0.5) ? ['Ex.A', 'Ex.Priority'] : [] };
      const review = reviewDetected(detected, mine, chance(0.5) ? items : []);

      let ticks: ReadonlySet<string> = chance(0.5) ? first(review) : new Set();
      for (const l of review.lines) if (chance(0.4)) ticks = tick(review.lines, ticks, l.key, chance(0.7));
      const after = applyReview(review, ticks);
      applied += ticks.size;
      const why = JSON.stringify({ start, now, mine, ticks: [...ticks], after });

      const same = { ...after, starting_point: review.profile.starting_point } as Profile;
      // A type without states counts as not known, so nothing is asked about its states.
      const empty = after.types.filter((t) => t.states.length === 0).map((t) => t.name);
      const known = (d: ProcessDifference) => d.part !== 'state' || !empty.some((t) => is(t, d.type ?? ''));
      const keys = (r: Review, those = r.lines) => those.flatMap((l) => l.differences.filter(known).map((d) => d.key));
      const [done, left] = [
        review.lines.filter((l) => ticks.has(l.key)),
        review.lines.filter((l) => !ticks.has(l.key)),
      ];
      const again = reviewDetected(detected, same, chance(0.5) ? items : []);
      const shown = new Set(review.lines.flatMap((l) => l.differences.map((d) => d.key)));
      expect(
        keys(again)
          .filter((k) => shown.has(k))
          .sort(),
        why,
      ).toEqual(keys(review, left).sort());

      const names = (p: Profile) => p.levels.map((l) => l.name.toLowerCase());
      if (new Set(names(mine)).size === mine.levels.length)
        expect(new Set(names(after)).size, why).toBe(after.levels.length);
      const placed = after.levels.flatMap((l) => l.types.map((t) => t.toLowerCase()));
      expect(new Set(placed).size, why).toBe(placed.length);
      const inOrder = (p: Profile) => {
        const at = p.levels.map((l) => now.levels?.findIndex((x) => x.id === l.id) ?? -1).filter((x) => x >= 0);
        return at.every((x, i) => i === 0 || x > at[i - 1]!);
      };
      // Not when a level was matched without its id: then the ids do not tell the order.
      const byId = !review.lines.some(({ differences: [d] }) => {
        const mineNow = d.part === 'level' && review.profile.levels.find((l) => l.name === d.profile);
        return mineNow && d.kind !== 'gone' && !now.levels?.some((l) => l.id === mineNow.id);
      });
      if (byId && inOrder(review.profile)) expect(inOrder(after), why).toBe(true);

      // What no ticked line is about is as it was.
      const about = done.flatMap((l) => [
        ...l.brings,
        ...l.differences.flatMap((d) => (d.part === 'type' ? d.name : [])),
      ]);
      const other = (t: string) => !about.some((x) => is(x, t));
      const states = done.flatMap((l) =>
        l.differences.flatMap((d) => (d.part === 'state' ? [d.type ?? '', d.name] : [])),
      );
      const rest = (p: Profile) => ({
        types: p.types.filter((t) => other(t.name) && !states.some((x) => is(x, t.name))),
        places: p.levels.flatMap((l) => l.types.filter(other).map((t) => [t, l.id ?? l.name])).sort(),
        lists: [p.hidden_types.filter(other), p.dependency_types.filter(other)],
        blocked: p.blocked_states.filter((s) => !states.includes(s)),
        fields: Object.entries(p.fields).filter(([k]) => !done.some((l) => l.differences[0].name === k)),
        links: p.links.dependencies.filter((d) => !done.some((l) => l.differences[0].name === d.forward)),
      });
      expect(rest(after), why).toEqual(rest(review.profile));
    }
    expect(applied).toBeGreaterThan(4000);
  }, 30_000);

  it('shows the groups with the lines to apply ticked, and no checkbox for what items still use', () => {
    const items = [{ item_type: 'Task', state: 'New' }];
    const review = reviewDetected(detectedOf(changed), profileOf(base.shape), items);
    const list = createElement(DetectReview, { review, onBack: () => {}, onApply: () => {} });
    const html = renderToStaticMarkup(createElement(FluentProvider, null, list));
    expect([...html.matchAll(/<legend>(.*?)<\/legend>/g)].map((m) => m[1])).toEqual([
      'New in the process',
      'Changed in the process',
      'Gone from the process',
    ]);
    expect([html.match(/type="checkbox"/g)?.length, html.match(/checked=""/g)?.length]).toEqual([6, 6]);
    expect(html).toContain('Between Epics and Stories. With type Theme.');
    expect(html).toContain('Counts as in progress. Used by Epic and Story.');
    expect(html).toContain('1 loaded item still uses it, so it stays in the profile.');
    expect(html).toContain('Apply 6 changes');
  });
});
