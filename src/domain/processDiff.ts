import type { DependencyLink } from '../api/generated/DependencyLink';
import type { Level } from '../api/generated/Level';
import type { ProcessShape } from '../api/generated/ProcessShape';
import type { Profile } from '../api/generated/Profile';
import { strings } from './profileUpgrade';

// Compares a profile's starting point, the process now and the profile. In TypeScript only: every
// question is asked on the page. Cases: crates/adomap-core/testdata/process-diff.json.

type Side = 'start' | 'process' | 'profile';
// Not there: undefined. There, with nothing to compare: ''.
type Sides = Partial<Record<Side, string>>;
type Part = 'level' | 'type' | 'state' | 'link' | 'field';
type Kind = 'new' | 'gone' | 'changed' | 'conflict' | 'removed';

// The three sides hold the level of a type, the category of a state, the name of a level, the
// reverse name of a link type, or the reference name of a field.
export interface ProcessDifference extends Sides {
  /** Stable per question, so a closed line stays closed. */
  key: string;
  /** `removed`: a person took it out of the profile, so there is nothing to ask. */
  kind: Kind;
  part: Part;
  /** As the server writes it. A link type: its forward name. A field: its `FieldMap` key. */
  name: string;
  /** The type a state belongs to. */
  type?: string;
  /** The profile's level for a new or moved type. None: that level is new too, or not known. */
  into?: string;
  /** For a level the profile lacks: its types, the profile's level right above it, and its id. */
  types?: string[];
  below?: string;
  id?: string;
}

export interface ProcessComparison {
  /** Always in the same order. */
  differences: ProcessDifference[];
  /** Only without a starting point, when nobody can tell what is new from what was removed. */
  leftOut: { key: string; levels: string[]; types: string[] } | null;
}

const PARTS: readonly Part[] = ['level', 'type', 'state', 'link', 'field'];
// Detected only when a type on the profile's levels uses it, so a missing one is not gone.
const FIELD_IN_USE = 'blocked_flag';
// Among the fields of the starting point: the process that the project moved to, and that its own profile does not name
// because somebody said no.
export const DECLINED_PROCESS = 'declined:process';

const fold = (s: string): string => s.trim().toLowerCase();
// Not localeCompare: the order must not depend on the computer.
const order = (a: string, b: string): number => (a < b ? -1 : Number(a > b));
const same = (a = '', b = ''): boolean => fold(a) !== '' && fold(a) === fold(b);
// The first of two names that differ only in case wins.
const byName = <T extends { name: string }>(list: readonly T[]): Map<string, T> =>
  new Map([...list].reverse().map((x) => [fold(x.name), x]));
// A person can enter a link type the other way round.
const hasLink = (list: readonly DependencyLink[], d: DependencyLink): boolean =>
  list.some((x) => [x.forward, x.reverse].some((n) => same(n, d.forward) || same(n, d.reverse)));

function judge({ start, process, profile }: Sides): Kind | null {
  if (profile === undefined) return process === undefined ? null : start === undefined ? 'new' : 'removed';
  if (process === undefined) return start === undefined ? null : 'gone';
  if (!process || !profile || same(profile, process)) return null;
  // Both sides added it, with different values.
  if (start === undefined) return 'conflict';
  if (!start || same(start, process)) return null;
  return same(start, profile) ? 'changed' : 'conflict';
}

// By id, then by name, then by the most shared types: readers may give one level different ids.
function pairLevels(left: readonly Level[], right: readonly Level[], byTypes: boolean): Map<Level, Level> {
  const pairs = new Map<Level, Level>();
  const free = new Set(right);
  const scores: Array<(a: Level, b: Level) => number> = [
    (a, b) => Number(same(a.id, b.id)),
    (a, b) => Number(same(a.name, b.name)),
    (a, b) => (byTypes ? a.types.filter((t) => b.types.some((x) => same(t, x))).length : 0),
  ];
  for (const score of scores) {
    const found = left
      .flatMap((a) => [...free].map((b) => ({ a, b, n: pairs.has(a) ? 0 : score(a, b) })))
      .filter((x) => x.n > 0)
      .sort((x, y) => y.n - x.n || order(fold(x.a.name), fold(y.a.name)) || order(fold(x.b.name), fold(y.b.name)));
    for (const { a, b } of found) if (!pairs.has(a) && free.delete(b)) pairs.set(a, b);
  }
  return pairs;
}

type Row = Partial<Record<Side, Level>>;

function lineUp(known: readonly Level[] | undefined, process: readonly Level[], profile: readonly Level[]): Row[] {
  const start = known ?? [];
  const toProcess = pairLevels(start, process, true);
  const rest = (list: readonly Level[], used: Map<Level, Level>) => {
    const taken = new Set(used.values());
    return list.filter((l) => !taken.has(l));
  };
  const added = rest(process, toProcess);
  // An id tells that a level is the new one, also when it has the name of an old one.
  const isAdded = (l: Level) => added.some((a) => same(a.id, l.id)) && !start.some((x) => same(x.id, l.id));
  const old = profile.filter((l) => !isAdded(l));
  // A person moves types between levels, so types match the profile's levels only when no starting
  // point tells more. The starting point has the ids of the profile.
  const toProfile = pairLevels(start, old, false);
  const toAdded = pairLevels(added, rest(profile, toProfile), !known);
  return [
    ...start.map((l) => ({ start: l, process: toProcess.get(l), profile: toProfile.get(l) })),
    ...added.map((l) => ({ process: l, profile: toAdded.get(l) })),
    ...rest(rest(profile, toProfile), toAdded).map((l) => ({ profile: l })),
  ];
}

interface Line {
  line: ProcessDifference;
  marks: string[];
}

const markOf = (what: Part | 'place', ...path: Array<string | number>): string => JSON.stringify([what, ...path]);

// `marks` name what a line is about. What cannot be asked goes to `untold`, not to a line. A mark
// that is not settled keeps its old value in the next starting point.
function examine(now: ProcessShape, profile: Profile) {
  const start = profile.starting_point;
  const lines: Line[] = [];
  const untold: string[] = [];
  const add = (
    told: boolean,
    marks: string[],
    path: string[],
    line: Omit<ProcessDifference, 'key' | 'kind'>,
    compared: Sides = line,
  ): void => {
    const kind = judge(compared);
    // Added on both sides counts only when the old part was read. A person's own field stays quiet.
    const read = { level: start?.levels, type: start?.levels, state: start, link: undefined, field: undefined };
    if (kind === 'conflict' && compared.start === undefined && !read[line.part]) return;
    if (!told) {
      if (kind || compared.start !== undefined) untold.push(...marks);
    } else if (kind) {
      const what = kind === 'changed' || kind === 'conflict' ? ['to', fold(line.process ?? '')] : [kind];
      lines.push({ line: { key: JSON.stringify([line.part, ...path.map(fold), ...what]), kind, ...line }, marks });
    }
  };

  const hidden = new Set(strings(profile.hidden_types).map(fold));
  const rows = lineUp(start?.levels, now.levels ?? [], profile.levels);
  rows.forEach(({ start: old, process: level, profile: own }, i) => {
    const shown = level ?? old;
    if (!shown || !now.levels?.length) return;
    const isNew = !old && !own;
    // An empty type list means unknown. Offer the level once its types are known.
    const types = shown.types.filter((t) => !hidden.has(fold(t)));
    const told = !isNew || ((!start || !!start.levels) && types.length > 0);
    const above = now.levels.slice(0, now.levels.indexOf(shown)).reverse();
    const below = above.map((l) => rows.find((r) => r.process === l)?.profile?.name).find((n) => n);
    const twin = isNew && now.levels.some((l) => l !== shown && same(l.name, shown.name));
    const sides = { start: old?.name, process: level?.name, profile: own?.name };
    // The ids of the starting point stay. Those of a new level depend on how the process was read.
    const id = old || twin ? (old ?? shown).id : undefined;
    const marks = [markOf('level', i), ...(isNew ? shown.types.map((t) => markOf('place', fold(t))) : [])];
    add(told, marks, [(old ?? shown).name, ...(id ? [id] : [])], {
      part: 'level',
      name: shown.name,
      ...sides,
      ...(level && !own ? { types, below, id: (old ?? shown).id } : {}),
    });
  });

  const external = strings(profile.dependency_types);
  const named = [...profile.levels.flatMap((l) => l.types), ...external];
  const mine = byName([...profile.types, ...named.map((name) => ({ name, states: [] }))]);
  const before = byName(start?.types ?? []);
  const today = byName(now.types);
  for (const id of today.size > 0 ? new Set([...before.keys(), ...today.keys()]) : []) {
    const [s, p, m] = [before.get(id), today.get(id), mine.get(id)];
    const type = p ?? s;
    if (!type) continue;
    const levelOf = (side: Side) => rows.findIndex((r) => r[side]?.types.some((t) => fold(t) === id));
    const [from, to, own] = [levelOf('start'), levelOf('process'), levelOf('profile')];
    const target = rows[to];
    // Items of a type on no level are not loaded. That is also how the editor removes a type.
    const unused = own < 0 && !external.some((t) => fold(t) === id);
    const removed = !m || (unused && (from >= 0 || !p));
    const place = (there: boolean, i: number, side: Side) => (there ? (rows[i]?.[side]?.name ?? '') : undefined);
    const index = (there: boolean, i: number) => (there ? (i < 0 ? '' : String(i)) : undefined);
    // No move to a level that a person removed.
    const known = target?.start && !target.profile ? -1 : to;
    const marks = [markOf('place', id)];
    if (!p || !(s || m)) marks.push(markOf('type', id));
    else if (!hidden.has(id)) {
      // A move needs both levels, so they stay open with it.
      if (from >= 0 && !rows[from]?.process) marks.push(markOf('level', from));
      if (target && !target.start && !target.profile) marks.push(markOf('level', to));
    }
    const sides = {
      start: place(!!s, from, 'start'),
      process: place(!!p, to, 'process'),
      profile: place(!!m, own, 'profile'),
    };
    const line = { part: 'type' as const, name: type.name, ...sides, ...(p ? { into: target?.profile?.name } : {}) };
    // On no level in the starting point, a type can get one on both sides.
    const placed = p && !removed && from < 0 ? undefined : index(!!s, from);
    const compared = { start: placed, process: index(!!p, known), profile: index(!removed, own) };
    add(!hidden.has(id), marks, [id], line, compared);
    // The two ways to read a process list different system types, and no profile uses those. The
    // old starting point still knows them, so they are never asked about.
    if (!p && removed) untold.push(markOf('type', id));
    // Nobody was told about its place, or it has none for now.
    if (p && m && (to < 0 || own < 0 || known !== to)) untold.push(markOf('place', id));

    if (!p?.states.length || !m) continue;
    const [was, is, has] = [s?.states ?? [], p.states, m.states].map((l: typeof p.states) =>
      byName(l.filter((x) => !x.hidden)),
    );
    for (const state of new Set([...(was?.keys() ?? []), ...(is?.keys() ?? [])])) {
      add(!!start && !unused && !hidden.has(id) && m.states.length > 0, [markOf('state', id, state)], [id, state], {
        part: 'state',
        name: (is?.get(state) ?? was?.get(state))?.name ?? state,
        type: type.name,
        start: was?.get(state)?.category,
        process: is?.get(state)?.category,
        profile: has?.get(state)?.category,
      });
    }
  }

  // Only link types in use are listed, so one that is missing now is not gone.
  for (const d of now.dependencies ?? []) {
    const there = (list: readonly DependencyLink[] = []) => (hasLink(list, d) ? '' : undefined);
    const sides = { start: there(start?.dependencies), process: d.reverse, profile: there(profile.links.dependencies) };
    const path = [d.forward, d.reverse];
    add(!!start?.dependencies, [markOf('link', ...path)], path, { part: 'link', name: d.forward, ...sides });
  }

  const fields = profile.fields as unknown as Record<string, string | null | undefined>;
  const declined = strings(profile.declined_fields);
  for (const k of now.fields ? Object.keys({ ...start?.fields, ...now.fields }) : []) {
    const sides = { start: start?.fields?.[k], process: now.fields?.[k], profile: fields[k]?.trim() || undefined };
    // A field a person chose does not depend on the one the process had.
    if (!sides.process && (k === FIELD_IN_USE || !same(sides.start, sides.profile))) continue;
    if (declined.includes(k)) sides.start ??= '';
    add(!!start?.fields, [markOf('field', k)], [k], { part: 'field', name: k, ...sides });
  }
  return { start, rows, lines, untold };
}

function result(lines: readonly Line[], hasStart: boolean): ProcessComparison {
  const rank = (d: ProcessDifference) => PARTS.indexOf(d.part);
  // Two lines with one key are one question.
  const found = [...new Map(lines.map(({ line }) => [line.key, line])).values()].sort(
    (a, b) => rank(a) - rank(b) || order(a.key, b.key),
  );
  if (hasStart) return { differences: found, leftOut: null };
  const names = (part: Part) => found.filter((d) => d.part === part).map((d) => d.name);
  const [levels, types] = [names('level'), names('type')];
  const key = JSON.stringify(['left_out', levels.map(fold), types.map(fold)]);
  return { differences: [], leftOut: found.length > 0 ? { key, levels, types } : null };
}

export function compareProcess(now: ProcessShape, profile: Profile): ProcessComparison {
  const { start, lines } = examine(now, profile);
  return result(lines, !!start);
}

/** The profile's levels, with the server's id where one has none, so a later rename is recognised. */
export function levelsWithIds(now: ProcessShape, profile: Profile): Level[] {
  const rows = lineUp(profile.starting_point?.levels, now.levels ?? [], profile.levels);
  const taken = new Set(profile.levels.map((l) => l.id));
  return profile.levels.map((l) => {
    const row = rows.find((r) => r.profile === l);
    const id = row?.start?.id ?? row?.process?.id;
    return l.id || !id || taken.has(id) ? l : { ...l, id };
  });
}

/**
 * The starting point after a review: all that was offered counts as reviewed, picked or not. What
 * `compareProcess` could not offer keeps its old value, so it is still offered later. Keys in
 * `open` are not settled yet and come back next time. The open move of a type also brings back the
 * line of a new or gone level that it needs, and an open new level the moves to it. None for an old
 * profile whose line is open.
 */
export function reviewedStart(
  now: ProcessShape,
  profile: Profile,
  open: ReadonlySet<string> = new Set(),
): ProcessShape | undefined {
  const { start, rows, lines, untold } = examine(now, profile);
  if (!start && open.has(result(lines, false).leftOut?.key ?? '')) return undefined;
  const marks = new Set([...untold, ...lines.flatMap((l) => (open.has(l.line.key) ? l.marks : []))]);
  const waits = (...mark: Parameters<typeof markOf>) => marks.has(markOf(...mark));
  const settle = <T>(today: readonly T[], old: readonly T[], waiting: (x: T) => boolean): T[] => [
    ...today.filter((x) => !waiting(x)),
    ...old.filter(waiting),
  ];

  const before = byName(start?.types ?? []);
  const types = settle(now.types, start?.types ?? [], (t) => waits('type', fold(t.name))).map((t) => {
    const old = before.get(fold(t.name))?.states ?? [];
    const waiting = (s: { name: string }) => waits('state', fold(t.name), fold(s.name));
    return { ...t, states: t.states.length > 0 ? settle(t.states, old, waiting) : old };
  });
  const position = (l?: Level) => (l ? (now.levels ?? []).indexOf(l) : rows.length);
  const levels = rows
    .map(({ start: old, process: level }, i) => {
      const kept = waits('level', i) ? old : level;
      const placed = settle(level?.types ?? [], old?.types ?? [], (t) => waits('place', fold(t)));
      // The old id is the one the profile's level has.
      return { level, kept: kept && { ...kept, id: old?.id ?? kept.id, types: placed } };
    })
    .sort((a, b) => position(a.level) - position(b.level))
    .flatMap(({ kept }) => kept ?? []);
  const links = start?.dependencies ?? [];
  const added = (now.dependencies ?? []).filter((d) => !hasLink(links, d) && !waits('link', d.forward, d.reverse));
  const inUse = start?.fields?.[FIELD_IN_USE];
  const fields = settle(
    Object.entries({ ...(inUse ? { [FIELD_IN_USE]: inUse } : {}), ...now.fields }),
    Object.entries(start?.fields ?? {}),
    ([k]) => waits('field', k),
  );
  const declined = start?.fields?.[DECLINED_PROCESS];
  return {
    types: now.types.length > 0 ? types : (start?.types ?? []),
    levels: now.levels?.length ? levels : start?.levels,
    // Links out of use stay, so one a person removed is not offered again when it is used again.
    dependencies: now.dependencies ? [...links, ...added] : start?.dependencies,
    link_types: now.link_types ?? start?.link_types,
    fields: now.fields
      ? { ...Object.fromEntries(fields), ...(declined && { [DECLINED_PROCESS]: declined }) }
      : start?.fields,
    ...(start?.unlisted_states && { unlisted_states: start.unlisted_states }),
  };
}
