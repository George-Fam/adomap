import { describe, expect, it } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/process-diff.json';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { ProcessShape } from '../../api/generated/ProcessShape';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { UnknownUse } from '../../api/generated/UnknownUse';
import { compareProcess } from '../../domain/processDiff';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY, projectEntry } from '../../domain/settings';
import { randomProcesses } from '../../testing/processes';
import { linkName, reviewDetected, tick } from './detectAgain';
import {
  askedScope,
  processQuestions,
  settle,
  type Answers,
  type CheckedProcess,
  type Questions,
} from './processQuestions';

const { base } = shared;
const shape = base.shape as unknown as ProcessShape;
const state = (name: string, category = 'in_progress') => ({ name, category });
const coloured = (types: ProcessShape['types']) =>
  types.map((t) => ({
    ...t,
    color: 'aa',
    states: t.states.map(({ name, category }) => ({ name, category, color: 'aa' })),
  }));
const mine = { ...base.profile, types: coloured(shape.types), starting_point: shape } as unknown as Profile;
const old: Profile = { ...mine, starting_point: undefined };

function checked(changes: object = {}, hidden: string[] = []): CheckedProcess {
  const now = { ...shape, ...changes } as ProcessShape;
  const fields = { ...base.profile.fields, ...now.fields } as unknown as Profile['fields'];
  const profile = { ...mine, types: coloured(now.types), levels: now.levels ?? [], fields, starting_point: now };
  return { profile, server_fields: [], team_hidden_types: hidden };
}

type Loaded = { items?: Array<[type: string, state: string]>; unknown?: UnknownUse };

function snapOf(profile: Profile, { items = [], unknown }: Loaded = {}, over: Partial<AppSnapshot> = {}): AppSnapshot {
  const project = { ...projectEntry('a', 'Atlas'), process_template_id: 't1' };
  const loaded = items.map(([item_type, s]) => ({ item_type, state: s }));
  const current = { profile };
  return {
    settings: { ...DEFAULT_SETTINGS, projects: [project], active_project: 'a' },
    has_token: true,
    profile,
    profile_source: 'process_default',
    profile_role: 'process',
    profiles: [{ id: 'p', name: 'P', process_template_id: 't1', projects: ['a', 'b'], current }],
    data: { items: loaded, unknown } as unknown as Snapshot,
    fetched_at: 1,
    warnings: [],
    ...over,
  };
}

const ask = (snap: AppSnapshot, found: CheckedProcess): Questions => {
  const q = processQuestions(snap, found);
  if (!q) throw new Error('nobody is asked');
  return q;
};
const nameOf = (q: Questions['list'][number]): string => {
  if (q.kind === 'line') return `${q.line.group} ${q.line.differences[0].part} ${q.line.differences[0].name}`;
  return q.kind === 'state' ? `unlisted ${q.type} ${q.state}` : q.kind === 'level' ? `hide ${q.level}` : q.kind;
};
const names = (q: Questions): string[] => q.list.map(nameOf);
const answers = (q: Questions, by: Record<string, boolean | string>): Answers =>
  new Map(q.list.flatMap((x) => (nameOf(x) in by ? [[x.key, by[nameOf(x)]]] : []))) as Answers;

const more = {
  types: [
    ...shape.types.map((t) => (t.name === 'Story' ? { ...t, states: [...t.states, state('Testing')] } : t)),
    { name: 'Goal', states: [state('Open')] },
    // On no level: no question.
    { name: 'System type', states: [state('Open')] },
  ],
  levels: [{ name: 'Goals', types: ['Goal'], id: 'Ex.Goals' }, ...shape.levels!],
  fields: { ...shape.fields, closed_date: 'Ex.Closed' },
};

describe('the questions of the daily check', () => {
  it('asks about the profile in use, for those who use it', () => {
    const at = (over: Partial<AppSnapshot>, template = 't1') => {
      const snap = snapOf(mine, {}, over);
      const projects = snap.settings!.projects.map((p) => ({ ...p, process_template_id: template }));
      return askedScope({ ...snap, settings: { ...snap.settings!, projects } });
    };
    expect(at({})).toBe('process');
    expect(at({ profile_role: 'own' })).toBe('project');
    expect(at({ profile_role: 'shared' })).toBe('shared');
    // The profile that they share is for another process.
    expect(at({ profile_role: 'shared' }, 't2')).toBe('project');
    expect(at({ profile_role: 'fallback' })).toBeNull();
    expect(at({}, '')).toBeNull();
    expect(at({ profile: null })).toBeNull();
    expect(processQuestions(snapOf(mine, {}, { data: null }), checked(more))).toBeNull();
  });

  it('saves a yes and a no, and asks again about what is left open', () => {
    const snap = snapOf(mine, { items: [['Story', 'Testing'], ['Story', 'New']] }); // prettier-ignore
    const q = ask(snap, checked(more));
    expect(names(q)).toEqual(['new level Goals', 'new state Testing', 'new field closed_date']);
    expect(q.list.map((x) => x.items)).toEqual([0, 1, 0]);
    expect(settle(snap, q, new Map())).toMatchObject({ profile: null, overlay: null, shown: [] });

    const { profile, scope } = settle(snap, q, answers(q, { 'new level Goals': true, 'new field closed_date': false }));
    expect(scope).toBe('process');
    expect(profile!.levels.map((l) => l.name)).toEqual(['Goals', 'Epics', 'Stories', 'Tasks']);
    expect(profile!.types.find((t) => t.name === 'Story')?.states).toHaveLength(2);
    expect([profile!.fields.closed_date, profile!.declined_fields]).toEqual([null, ['closed_date']]);
    // Nobody was asked about the type on no level. "Detect again" lists it.
    const system = (p: Profile) => p.types.some((t) => t.name === 'System type');
    expect([system(profile!), system(reviewDetected(checked(more), profile!).profile)]).toEqual([false, true]);
    const next = ask(snapOf(profile!), checked(more));
    expect(names(next)).toEqual(['new state Testing']);
    const done = settle(snapOf(profile!), next, answers(next, { 'new state Testing': false })).profile!;
    expect(names(ask(snapOf(done), checked(more)))).toEqual([]);
  });

  it('asks about the saved profile, not about the one with new fields for this visit', () => {
    const filled = { ...mine, fields: { ...mine.fields, closed_date: 'Ex.Closed' } };
    const snap = { ...snapOf(mine), profile: filled };
    const q = ask(snap, checked(more));
    expect(names(q)).toContain('new field closed_date');
    const { profile } = settle(snap, q, answers(q, { 'new state Testing': true }));
    expect(profile!.fields.closed_date).toBeNull();
  });

  it('asks about an old profile in two rounds', () => {
    const link = { forward: 'Ex.Gate.Next', reverse: 'Ex.Gate.Prev' };
    const load = (p: Profile) => snapOf(p, { unknown: { links: [{ link, items: 1, reviewed: false }], states: [] } });
    const snap = load(old);
    const q = ask(snap, checked(more));
    expect([names(q), q.more]).toEqual([['unknown level Goals'], true]);
    const rest = ['new state Testing', 'new link Ex.Gate.Next', 'new field closed_date'];
    for (const answer of [true, false]) {
      const after = settle(snap, q, answers(q, { 'unknown level Goals': answer })).profile!;
      const next = ask(load(after), checked(more));
      expect([names(next), next.more]).toEqual([rest, false]);
    }
    // What is open in the first round comes back, although the profile has a starting point by now.
    const two = { ...more, levels: [{ name: 'Plans', types: ['Plan'], id: 'Ex.Plans' }, ...more.levels] };
    const found = checked({ ...two, types: [...more.types, { name: 'Plan', states: [state('Open')] }] });
    const both = ask(snap, found);
    expect(names(both)).toEqual(['unknown level Goals', 'unknown level Plans']);
    const after = settle(snap, both, answers(both, { 'unknown level Goals': false })).profile!;
    expect(names(ask(load(after), found))).toEqual(['new level Plans', ...rest]);
  });

  it('asks about a new level before the types that a person has somewhere else', () => {
    const [epics, stories, tasks] = shape.levels!;
    const plans = { name: 'Plans', types: ['Story', 'Bug'], id: 'Ex.Plans' };
    const found = checked({ levels: [plans, epics, { ...stories!, types: [] }, tasks] });
    const own = mine.levels.map((l) => ({ ...l, types: l.name === 'Tasks' ? ['Task', 'Story', 'Bug'] : l.name === 'Epics' ? l.types : [] })); // prettier-ignore
    const snap = snapOf({ ...mine, levels: own });
    const q = ask(snap, found);
    expect([names(q), q.more]).toEqual([['new level Plans'], true]);
    const no = settle(snap, q, answers(q, { 'new level Plans': false })).profile!;
    expect(processQuestions(snapOf(no), found)?.list).toEqual([]);
    const yes = settle(snap, q, answers(q, { 'new level Plans': true })).profile!;
    const next = ask(snapOf(yes), found);
    expect([names(next), next.more]).toEqual([['conflict type Bug', 'conflict type Story'], false]);
    // One answer does not come back while the other one is open.
    const one = settle(snapOf(yes), next, answers(next, { 'conflict type Bug': false })).profile!;
    expect(names(ask(snapOf(one), found))).toEqual(['conflict type Story']);
  });

  it('does not ask again about a gone level while the move of its type is open', () => {
    const [epics, stories, tasks] = shape.levels!;
    const found = checked({ levels: [epics, { ...tasks!, types: ['Task', ...stories!.types] }] });
    const snap = snapOf({ ...mine, levels: shape.levels! });
    const q = ask(snap, found);
    expect(names(q)).toContain('changed type Story');
    const after = settle(snap, q, answers(q, { 'gone level Stories': false })).profile!;
    expect(names(ask(snapOf(after), found))).toEqual(names(q).filter((n) => n !== 'gone level Stories').map((n) => n.replace('changed', 'conflict'))); // prettier-ignore
  });

  it('does not take a part that was not read, or that items use, for gone', () => {
    const gone = {
      types: shape.types.slice(0, 3).map((t) => ({ ...t, states: t.states.slice(0, 1) })),
      levels: shape.levels!.slice(0, 2),
    };
    const snap = (items: Loaded['items']) => snapOf(mine, { items });
    const lines = names(ask(snap([]), checked(gone)));
    expect(lines).toContain('gone state Done');
    expect(lines).toContain('gone type Bug');
    const used = names(ask(snap([['Story', 'Done'], ['Bug', 'New']]), checked(gone))); // prettier-ignore
    expect(used.filter((n) => /Done|Bug/.test(n))).toEqual([]);
    const unread = { types: shape.types.map((t) => ({ ...t, states: [] })), levels: undefined, fields: undefined };
    expect(names(ask(snap([]), checked(unread)))).toEqual([]);
  });

  it('asks once about links and states that only the items show', () => {
    const link = { forward: 'Ex.Gate.Next', reverse: 'Ex.Gate.Prev' };
    const unknown: UnknownUse = {
      links: [{ link, items: 4, reviewed: false }],
      states: [
        { item_type: 'Story', state: 'Waiting', items: 3, reviewed: false },
        { item_type: 'Epic', state: 'Parked', items: 2, reviewed: false },
        { item_type: 'Task', state: 'Asked', items: 1, reviewed: true },
      ],
    };
    const snap = (p: Profile) => snapOf(p, { unknown });
    const q = ask(snap(mine), { ...checked(), link_names: { [link.reverse]: 'Waits at' } });
    expect(linkName(q.review, link.reverse)).toBe('Waits at');
    expect(names(q)).toEqual(['new link Ex.Gate.Next', 'unlisted Story Waiting', 'unlisted Epic Parked']);
    expect(q.list.map((x) => x.items)).toEqual([4, 3, 2]);
    const given = {
      'new link Ex.Gate.Next': true,
      'unlisted Story Waiting': 'completed',
      'unlisted Epic Parked': false,
    };
    const p = settle(snap(mine), q, answers(q, given)).profile!;
    expect(p.links.dependencies).toEqual([...mine.links.dependencies, link]);
    expect(p.types.find((t) => t.name === 'Story')?.states.at(-1)).toEqual({
      ...state('Waiting', 'completed'),
      color: '',
    });
    expect(p.starting_point?.unlisted_states).toEqual({ Story: ['Waiting'], Epic: ['Parked'] });
    // The loaded data is still from before the answers.
    expect(names(ask(snap(p), checked()))).toEqual([]);
    // The process lists the state again.
    const back = shape.types.map((t) => (t.name === 'Epic' ? { ...t, states: [...t.states, state('Parked')] } : t));
    expect(names(ask(snap(p), checked({ types: back })))).toEqual(['new state Parked']);
  });

  it('offers to hide a level that the team hides, for the project only', () => {
    const snap = snapOf(mine, { items: [['Epic', 'New']] }); // prettier-ignore
    const q = ask(snap, checked({}, ['Epic']));
    expect([names(q), q.list[0]?.items]).toEqual([['hide Epics'], 1]);
    const yes = settle(snap, q, answers(q, { 'hide Epics': true }));
    expect(yes).toMatchObject({ profile: null, overlay: { ...EMPTY_OVERLAY, hidden_types: ['Epic'] }, shown: [] });
    const no = settle(snap, q, answers(q, { 'hide Epics': false }));
    expect(no).toMatchObject({ profile: null, overlay: EMPTY_OVERLAY, shown: ['Epic'] });
    // No level would be left.
    expect(names(ask(snap, checked({}, ['Epic', 'Story', 'Bug', 'Task'])))).toEqual([]);

    // The "no" is for Epic: a level or a type that the team hides later is still a question.
    const [project] = snap.settings!.projects;
    const settings = { ...snap.settings!, projects: [{ ...project!, shown_types: ['Epic'] }] };
    const later = (p: Profile, hidden: string[]) => names(ask({ ...snapOf(p), settings }, checked({}, hidden)));
    expect(later(mine, ['Epic'])).toEqual([]);
    expect(later(mine, ['Epic', 'Task'])).toEqual(['hide Tasks']);
    const wider = {
      ...mine,
      levels: mine.levels.map((l) => (l.name === 'Epics' ? { ...l, types: ['Epic', 'Goal'] } : l)),
    };
    expect(later(wider, ['Epic', 'Goal'])).toContain('hide Epics');
  });

  it('asks whether an own profile is for the process that the project moved to', () => {
    const moved = { ...mine, process_template_id: 't0' };
    const own = (p: Profile) => snapOf(p, {}, { profile_role: 'own' });
    const q = ask(own(moved), checked());
    expect(names(q)).toEqual(['process']);
    expect(settle(own(moved), q, new Map()).profile).toBeNull();
    const yes = settle(own(moved), q, answers(q, { process: true })).profile!;
    expect(yes).toEqual({ ...moved, process_template_id: 't1' });

    const no = settle(own(moved), q, answers(q, { process: false })).profile!;
    expect(no.process_template_id).toBe('t0');
    expect(names(ask(own(no), checked()))).toEqual([]);
    // Also after another review, and until the project moves again.
    const next = ask(own(no), checked(more));
    const after = settle(own(no), next, answers(next, { 'new level Goals': true })).profile!;
    expect(names(ask(own(after), checked(more)))).not.toContain('process');
    const snap = own(after);
    const projects = snap.settings!.projects.map((p) => ({ ...p, process_template_id: 't2' }));
    expect(names(ask({ ...snap, settings: { ...snap.settings!, projects } }, checked()))).toContain('process');

    // Another answer does not decide it.
    const both = ask(own(moved), checked(more));
    const other = settle(own(moved), both, answers(both, { 'new level Goals': true })).profile!;
    expect(other.process_template_id).toBe('t0');
    expect(names(ask(own(other), checked(more)))).toContain('process');
  });

  it('gives a project its own profile for its own answers', () => {
    const all = snapOf(mine);
    const for_ = settle(all, ask(all, checked(more)), answers(ask(all, checked(more)), { 'new state Testing': true }), 'project'); // prettier-ignore
    expect([for_.scope, for_.profile?.name]).toEqual(['project', `${mine.name} (Atlas)`]);
  });

  it('saves only what was answered, and leaves the rest open for everybody', () => {
    const { chance, pick, change } = randomProcesses();
    const link = (n: string) => ({ forward: `${n}.Next`, reverse: `${n}.Prev` });
    // A level keeps its id when the process renames it.
    const nameOfDifference = ({ part, type, name, id }: { part: string; type?: string; name: string; id?: string }) =>
      [part, type, part === 'level' ? (id ?? name) : name].join(' ').toLowerCase();
    const content = ({ starting_point: _, origin: _o, declined_fields: _d, ...p }: Profile) => ({
      ...p,
      levels: p.levels.map(({ name, types }) => ({ name, types })),
    });
    let [answered, old] = [0, 0];
    for (let n = 0; n < 2500; n++) {
      const start = change(shape);
      const now = change(start);
      const own = change(start, true);
      let profile = {
        ...mine,
        types: coloured(own.types),
        levels: own.levels,
        fields: { ...mine.fields, points: null, ...own.fields },
        links: { parent: '', dependencies: own.dependencies },
        starting_point: chance(0.3) ? undefined : start,
      } as Profile;
      if (!profile.starting_point) old++;
      const found = { ...checked(now), server_fields: chance(0.5) ? ['Ex.A'] : [] };
      found.profile = { ...found.profile, types: coloured(now.types).map((t) => ({ ...t, color: 'bb' })) };
      const links = ['Dep', 'Gate', 'Wait'].filter(() => chance(0.4));
      const unknown = { links: links.map((l) => ({ link: link(l), items: 1, reviewed: false })), states: [] };
      const load = (p: Profile) => snapOf(p, { unknown });
      const why = JSON.stringify({ profile, now, unknown, server: found.server_fields });

      // What the starting point had and the profile did not, a person left out. After that, only a no can do it.
      const mayBeLeft = new Set<string>();
      const known = profile.starting_point ?? { types: [] };
      for (const t of known.types) {
        mayBeLeft.add(nameOfDifference({ part: 'type', name: t.name }));
        for (const x of t.states) mayBeLeft.add(nameOfDifference({ part: 'state', type: t.name, name: x.name }));
      }
      for (const l of known.levels ?? []) mayBeLeft.add(nameOfDifference({ part: 'level', ...l }));
      for (const d of known.dependencies ?? []) mayBeLeft.add(nameOfDifference({ part: 'link', name: d.forward }));
      for (const k of Object.keys(known.fields ?? {})) mayBeLeft.add(nameOfDifference({ part: 'field', name: k }));

      const given = new Set<string>();
      for (let round = 0; ; round++) {
        expect(round, why).toBeLessThan(40);
        const q = ask(load(profile), found);
        // An answer counts for good.
        expect(q.list.filter((x) => given.has(x.key)).map(nameOf), why).toEqual([]);
        if (q.list.length === 0) break;
        const { key } = pick(q.list);
        const picked = chance(0.5) ? tick(q.review.lines, new Set(), key, true) : new Set<string>();
        const answer = new Map(picked.size > 0 ? [...picked].map((k) => [k, true]) : [[key, false]]);
        for (const k of answer.keys()) given.add(k);
        answered += answer.size;
        const next = settle(load(profile), q, answer).profile!;

        // What is open does not look like something that a person left out.
        const no = new Set(picked.size > 0 ? [] : [key]);
        for (const k of no) for (const l of q.review.lines) if (l.needs.includes(k)) no.add(l.key);
        for (const l of q.review.lines)
          if (no.has(l.key)) for (const d of l.differences) mayBeLeft.add(nameOfDifference(d));
        const process = { ...now, dependencies: links.map(link) };
        const left = compareProcess(process, next).differences.filter((d) => d.kind === 'removed');
        expect(
          left.map(nameOfDifference).filter((x) => !mayBeLeft.has(x)),
          why,
        ).toEqual([]);
        // Nothing else decides about a field or a link.
        const after = ask(load(next), found).list.map((x) => x.key);
        const open = q.list.filter((x) => /^\["(field|link)"/.test(x.key) && !given.has(x.key));
        expect(open.filter((x) => !after.includes(x.key)).map(nameOf), why).toEqual([]);

        // A no changes nothing, and a yes only what it is about.
        if (picked.size === 0) expect(content(next), why).toEqual(content(profile));
        const lines = q.review.lines.filter((l) => picked.has(l.key));
        const about = new Set(lines.flatMap((l) => [...l.brings, ...l.differences.flatMap((d) => [d.name, d.type ?? ''])]).map((x) => x.toLowerCase())); // prettier-ignore
        const others = (p: Profile) => [
          p.types.filter((t) => !about.has(t.name.toLowerCase())),
          p.links.dependencies.filter((d) => !about.has(d.forward.toLowerCase())),
          Object.entries(p.fields).filter(([k]) => !about.has(k)),
        ];
        expect(others(next), why).toEqual(others(profile));
        profile = next;
      }
    }
    expect(answered).toBeGreaterThan(5000);
    expect(old).toBeGreaterThan(500);
  }, 60_000);

  it('does not ask about a missing level that the team hides', () => {
    // As 0.8.0 saved it.
    const without = (p: Profile): Profile => ({
      ...p,
      types: p.types.filter((t) => t.name !== 'Epic'),
      levels: p.levels.filter((l) => l.name !== 'Epics'),
    });
    const [first, now] = [without(old), checked(more, ['Epic'])];
    const q = ask(snapOf(first), now);
    expect(names(q)).toEqual(['unknown level Goals']);
    expect(reviewDetected(now, first).lines.map((l) => l.differences[0].name)).toContain('Epics');
    const after = settle(snapOf(first), q, answers(q, { 'unknown level Goals': true })).profile!;
    const next = ask(snapOf(after), now);
    expect([names(next), next.more]).toEqual([['new state Testing', 'new field closed_date'], false]);
    // A project whose team shows it, or the same one later.
    expect(names(ask(snapOf(after), checked(more)))).toContain('new level Epics');
    // The level has a type that the team shows.
    const wider = {
      ...more,
      levels: more.levels.map((l) => (l.name === 'Epics' ? { ...l, types: ['Epic', 'Plan'] } : l)),
    };
    const plan = { ...wider, types: [...more.types, { name: 'Plan', states: [state('Open')] }] };
    expect(names(ask(snapOf(after), checked(plan, ['Epic'])))).toContain('new level Epics');
  });

  it('asks projects with a process of their own and a shared profile about new things only', () => {
    const xml = (changes: object = {}) => ({ ...checked(changes), process_per_project: true });
    const errand = { name: 'Errand', states: [state('Open')] };
    const quill = xml({
      types: [...shape.types, errand],
      levels: shape.levels!.map((l) => (l.name === 'Tasks' ? { ...l, types: [...l.types, 'Errand'] } : l)),
    });
    const testing = [...shape.types[1]!.states, state('Testing')];
    const reed = xml({ types: shape.types.map((t) => (t.name === 'Story' ? { ...t, states: testing } : t)) });
    for (const answer of [true, false]) {
      const q = ask(snapOf(mine), quill);
      expect(names(q)).toEqual(['new type Errand']);
      const one = settle(snapOf(mine), q, answers(q, { 'new type Errand': answer })).profile!;
      // Reed never had the type, so it is not gone there.
      const r = ask(snapOf(one), reed);
      expect(names(r)).toEqual(['new state Testing']);
      const two = settle(snapOf(one), r, answers(r, { 'new state Testing': answer })).profile!;
      expect(two.types.some((t) => t.name === 'Errand')).toBe(answer);
      expect([names(ask(snapOf(two), quill)), names(ask(snapOf(two), reed))]).toEqual([[], []]);
    }
    // The same new level can have another id in each project.
    const goals = (id: string) => xml({ ...more, levels: [{ name: 'Goals', types: ['Goal'], id }, ...shape.levels!] });
    const q = ask(snapOf(mine), goals('Ex.1'));
    for (const answer of [true, false]) {
      const after = settle(snapOf(mine), q, answers(q, { 'new level Goals': answer })).profile!;
      expect(names(ask(snapOf(after), goals('Ex.2')))).not.toContain('new level Goals');
    }
    // Renamed, changed, moved and gone: only for a project that is alone with its profile.
    const [epics, , tasks] = shape.levels!;
    const other = {
      types: [{ name: 'Epic', states: [state('New'), state('Done', 'completed')] }, ...shape.types.slice(1, 3)],
      levels: [
        { ...epics!, name: 'Big things' },
        { ...tasks!, types: ['Task', 'Story'] },
      ],
    };
    expect(names(ask(snapOf(mine), xml(other)))).toEqual([]);
    const profiles = snapOf(mine).profiles.map((p) => ({ ...p, projects: ['a'] }));
    const alone = names(ask(snapOf(mine, {}, { profiles }), xml(other)));
    expect(alone).toEqual(names(ask(snapOf(mine), checked(other))));
    expect(alone.length).toBeGreaterThan(3);
  });

  it('comes to rest when two projects with a process of their own answer in turns', () => {
    const { chance, pick, change } = randomProcesses();
    const thingsOf = (q: Questions['list'][number]) =>
      q.kind === 'line' ? q.line.differences.map((d) => [d.part, d.type, d.id ?? d.name].join(' ').toLowerCase()) : [];
    let answered = 0;
    for (let n = 0; n < 1500; n++) {
      const start = change(shape);
      const projects = [change(start), change(start)].map((now) => ({ ...checked(now), process_per_project: true }));
      const own = change(start, true);
      const why = JSON.stringify({ start, own, projects: projects.map((p) => p.profile.starting_point) });
      let profile = {
        ...mine,
        types: coloured(own.types),
        levels: own.levels,
        fields: { ...mine.fields, points: null, ...own.fields },
        links: { parent: '', dependencies: own.dependencies },
        starting_point: chance(0.3) ? undefined : start,
      } as Profile;
      const given = new Set<string>();
      let resting = 0;
      for (let turn = 0; resting < projects.length; turn++) {
        expect(turn, why).toBeLessThan(80);
        const found = projects[turn % projects.length]!;
        const q = ask(snapOf(profile), found);
        // One is asked again about nothing that the other one answered.
        const again = q.list.filter((x) => thingsOf(x).some((t) => given.has(t)));
        expect(again.map(nameOf), why).toEqual([]);
        if (q.list.length === 0) {
          resting++;
          continue;
        }
        resting = 0;
        const { key } = pick(q.list);
        const picked = chance(0.5) ? tick(q.review.lines, new Set(), key, true) : new Set([key]);
        const yes = picked.size > 1 || chance(0.5);
        for (const x of q.list) if (picked.has(x.key)) for (const t of thingsOf(x)) given.add(t);
        answered += picked.size;
        const next = settle(snapOf(profile), q, new Map([...picked].map((k) => [k, yes]))).profile!;
        // An answer only adds: nothing that is there goes away or changes.
        for (const t of profile.types)
          expect(next.types.find((x) => x.name === t.name)?.states.slice(0, t.states.length), why).toEqual(t.states);
        for (const l of profile.levels)
          expect(next.levels.find((x) => x.name === l.name)?.types, why).toEqual(expect.arrayContaining(l.types));
        expect(next.links.dependencies, why).toEqual(expect.arrayContaining(profile.links.dependencies));
        for (const [k, v] of Object.entries(profile.fields))
          if (v) expect(next.fields[k as keyof Profile['fields']], why).toBe(v);
        if (!yes) expect(next.types, why).toEqual(profile.types);
        profile = next;
      }
    }
    expect(answered).toBeGreaterThan(1500);
  }, 60_000);
});
