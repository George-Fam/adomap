import type { Level } from '../../api/generated/Level';
import type { ProcessShape } from '../../api/generated/ProcessShape';
import type { Profile } from '../../api/generated/Profile';
import type { StateDef } from '../../api/generated/StateDef';
import type { TypeDef } from '../../api/generated/TypeDef';
import type { WorkItem } from '../../api/generated/WorkItem';
import { compareProcess, levelsWithIds, reviewedStart, type ProcessDifference } from '../../domain/processDiff';
import { OPTIONAL_FIELDS, setField, type OptionalField } from './profileEdit';

// `unknown`: the profile is too old to tell what is new from what a person removed.
export type Group = 'new' | 'changed' | 'conflict' | 'unknown' | 'gone' | 'removed';
export const GROUPS: readonly Group[] = ['new', 'changed', 'conflict', 'unknown', 'gone', 'removed'];

export interface ReviewLine {
  key: string;
  group: Group;
  /** One question: a state of several types, or a level with the types that come with it. */
  differences: [ProcessDifference, ...ProcessDifference[]];
  /** For a level the profile lacks. */
  brings: string[];
  /** Loaded items that use something gone. None: not known. */
  uses?: number | undefined;
  /** Keys of the lines this one cannot do without: they are picked with it. */
  needs: string[];
  /** Why it cannot be picked. `types`: they would lose their level. `line`: one it needs. */
  blocked?: { by: 'items' | 'name' } | { by: 'types'; types: string[] } | { by: 'line'; key: string };
}

export interface Review {
  lines: ReviewLine[];
  detected: Profile;
  /** The profile with all that needs no question. */
  profile: Profile;
  /** Keys of the differences that nobody could answer. They come back next time. */
  open: string[];
  /** Fields of the profile that the server does not list. */
  unlisted: Record<string, string>;
  /** What Azure DevOps calls the link types, by reference name. */
  linkNames: Record<string, string>;
}

/** For a text. The reference name if Azure DevOps gave no name. */
export const linkName = ({ linkNames }: Pick<Review, 'linkNames'>, reference: string): string =>
  Object.hasOwn(linkNames, reference) ? (linkNames[reference] ?? reference) : reference;

type Items = ReadonlyArray<Pick<WorkItem, 'item_type' | 'state'>>;

const fold = (s: string): string => s.trim().toLowerCase();
const same = (a: string, b: string): boolean => fold(a) === fold(b);
const named = <T extends { name: string }>(list: readonly T[], name: string): T | undefined =>
  list.find((x) => same(x.name, name));
const has = (list: readonly string[], name: string): boolean => list.some((x) => same(x, name));
const levelOf = (p: Profile, type: string): Level | undefined => p.levels.find((l) => has(l.types, type));

/** Without the lines that cannot be picked, or that miss one they need. */
export function closed(lines: readonly ReviewLine[], keys: Iterable<string>): Set<string> {
  const picked = new Set(keys);
  const fits = (l: ReviewLine): boolean => !l.blocked && l.needs.every((k) => picked.has(k));
  for (let n = -1; n !== picked.size;) {
    n = picked.size;
    for (const l of lines) if (!fits(l)) picked.delete(l.key);
  }
  return picked;
}

export const tickedAtFirst = (lines: readonly ReviewLine[]): Set<string> =>
  closed(
    lines,
    lines.filter((l) => l.group === 'new' || l.group === 'changed').map((l) => l.key),
  );

/** Picking a line picks what it needs, and leaving one out leaves out what needs it. */
export function tick(lines: readonly ReviewLine[], picked: ReadonlySet<string>, key: string, on: boolean): Set<string> {
  if (!on)
    return closed(
      lines,
      [...picked].filter((k) => k !== key),
    );
  const wanted = new Set([key]);
  for (const k of wanted) for (const n of lines.find((l) => l.key === k)?.needs ?? []) wanted.add(n);
  return closed(lines, [...picked, ...wanted]);
}

// Colours have no editor. A new type on no level is not a question: it only joins the list under Types.
function quietly(profile: Profile, detected: Profile, now: ProcessShape): Profile {
  const recolour = <T extends { name: string; color: string }>(mine: T, theirs?: T): T =>
    theirs ? { ...mine, color: theirs.color } : mine;
  const types = profile.types.map((t) => {
    const d = named(detected.types, t.name);
    return { ...recolour(t, d), states: t.states.map((s) => recolour(s, named(d?.states ?? [], s.name))) };
  });
  const placed = (now.levels ?? []).flatMap((l) => l.types);
  const added = now.levels?.length
    ? detected.types.filter((t) => !named(types, t.name) && !has(placed, t.name) && !levelOf(profile, t.name))
    : [];
  const text = (mine: string, theirs: string): string => (mine.trim() ? mine : theirs);
  const optional: readonly string[] = OPTIONAL_FIELDS;
  const theirs = detected.fields as unknown as Record<string, string | null>;
  const fields = Object.fromEntries(
    Object.entries({ ...theirs, ...profile.fields }).map(([k, v]) => [
      k,
      optional.includes(k) ? (v ?? null) : text(v ?? '', theirs[k] ?? ''),
    ]),
  ) as unknown as Profile['fields'];
  return {
    ...profile,
    name: text(profile.name, detected.name),
    process_template_id: profile.process_template_id || detected.process_template_id,
    levels: levelsWithIds(now, profile),
    types: [...types, ...added],
    hidden_types: [...profile.hidden_types, ...detected.hidden_types.filter((t) => named(added, t))],
    links: { ...profile.links, parent: text(profile.links.parent, detected.links.parent) },
    fields,
  };
}

// What an old profile lacks counts as reviewed, and what only the profile has was once in the process.
function startOfOld(p: Profile, detected: Profile, now: ProcessShape): ProcessShape | undefined {
  const start = reviewedStart(now, p);
  if (!start || detected.types.length === 0) return start;
  const plain = (t: Pick<TypeDef, 'states'>) => t.states.map(({ name, category }) => ({ name, category }));
  const names = [...p.levels.flatMap((l) => l.types), ...p.dependency_types];
  const mine = [...p.types, ...names.filter((n) => !named(p.types, n)).map((name) => ({ name, states: [] }))];
  const gone = mine.filter((t) => !named(detected.types, t.name));
  const types = start.types.map((t) => {
    const theirs = named(detected.types, t.name)?.states ?? [];
    const old = plain(named(p.types, t.name) ?? { states: [] });
    return theirs.length > 0 ? { ...t, states: [...t.states, ...old.filter((s) => !named(theirs, s.name))] } : t;
  });
  return { ...start, types: [...types, ...gone.map((t) => ({ name: t.name, states: plain(t) }))] };
}

// The comparison trusts a field that a person chose. Here the server has listed its fields.
function unlistedFields(p: Profile, detected: Profile, listed: readonly string[]): Record<string, string> {
  const own = OPTIONAL_FIELDS.flatMap((k) => (p.fields[k] ? [[k, p.fields[k]] as const] : []));
  const missing = own.filter(([k, v]) => !has(listed, v) && !same(v, detected.fields[k] ?? ''));
  return Object.fromEntries(listed.length > 0 ? missing : []);
}
// The starting point remembers such a field under a key that no field has, so it is asked about once.
const unlistedKey = (name: string): string => `unlisted:${name}`;

/**
 * What a person is asked after a detection for an existing profile. `items`: the loaded ones, if any. `asks`: nobody sees
 * the profile before it is saved, so what needs no question stays as it is, and open. `additions`: only what is new,
 * because the starting point can come from another project whose process differs.
 */
export function reviewDetected(
  {
    profile: detected,
    server_fields,
    link_names,
  }: { profile: Profile; server_fields?: readonly string[]; link_names?: Record<string, string> },
  current: Profile,
  items?: Items,
  asks?: 'all' | 'additions',
): Review {
  const now = detected.starting_point ?? { types: [] };
  const base = asks ? { ...current, levels: levelsWithIds(now, current) } : quietly(current, detected, now);
  const old = !current.starting_point;
  const profile = old ? { ...base, starting_point: startOfOld(base, detected, now) } : base;
  const all = compareProcess(now, profile).differences;
  const compared = asks === 'additions' ? all.filter((d) => d.kind === 'new' || d.kind === 'removed') : all;
  const unlisted = asks === 'additions' ? {} : unlistedFields(profile, detected, server_fields ?? []);
  const found = [...compared];
  for (const [name, own] of Object.entries(unlisted)) {
    if (profile.starting_point?.fields?.[unlistedKey(name)] === own) continue;
    if (compared.some((d) => d.part === 'field' && d.name === name)) continue;
    const process = detected.fields[name as OptionalField] ?? undefined;
    const key = JSON.stringify(['field', name, 'unlisted', fold(own)]);
    found.push({ key, kind: process ? 'conflict' : 'gone', part: 'field', name, profile: own, process });
  }
  const loaded = new Map<string, number>();
  for (const i of items ?? [])
    for (const k of [fold(i.item_type), `${fold(i.item_type)}\n${fold(i.state)}`])
      loaded.set(k, (loaded.get(k) ?? 0) + 1);
  const countOf = (d: ProcessDifference): number =>
    loaded.get(d.part === 'state' ? `${fold(d.type ?? '')}\n${fold(d.name)}` : fold(d.name)) ?? 0;

  const levels = found.filter((d) => d.part === 'level' && d.types);
  const types = found.filter((d) => d.part === 'type');
  // A type that a person removed does not come back with a new level.
  const comes = (level: ProcessDifference, t: ProcessDifference): boolean =>
    !t.into &&
    has(level.types ?? [], t.name) &&
    t.kind !== 'conflict' &&
    (t.kind !== 'removed' || level.kind === t.kind);
  const lines = new Map<string, ReviewLine>();
  // An open move to a new level would keep that open too. `settle` keeps the places that the types had.
  const open = all.filter((d) => !compared.includes(d) && d.part !== 'type').map((d) => d.key);
  for (const d of found) {
    if (d.part === 'type' && d.kind !== 'gone') {
      // Its level is not known. A type on no level of the process is not a question.
      if (!now.levels?.length || (d.process && !d.into && !levels.some((l) => has(l.types ?? [], d.name))))
        open.push(d.key);
      if (asks && d.kind === 'new' && !d.process) open.push(d.key);
      if (open.includes(d.key) || !d.process || levels.some((l) => comes(l, d))) continue;
    }
    const along = types.filter((t) => d.types && comes(d, t));
    const brings = (d.types ?? []).filter((name) =>
      types.some((t) => same(t.name, name)) ? named(along, name) : !levelOf(profile, name),
    );
    const empty = d.kind === 'new' && !!d.types && brings.length === 0;
    const group = old && (d.kind === 'new' || (d.kind === 'removed' && d.part !== 'field')) ? 'unknown' : d.kind;
    const uses = d.kind === 'gone' && (d.part === 'type' || d.part === 'state') && items ? countOf(d) : undefined;
    const id = d.part === 'state' ? JSON.stringify([fold(d.name), d.kind, d.start, d.process, d.profile]) : d.key;
    const line = lines.get(id);
    if (!line)
      lines.set(id, {
        key: d.key,
        group: empty ? 'removed' : group,
        differences: [d, ...along],
        brings,
        uses,
        needs: [],
      });
    else {
      line.differences.push(d);
      if (uses !== undefined) line.uses = (line.uses ?? 0) + uses;
    }
  }
  const asked = [...lines.values()];
  relate(asked, profile);
  open.push(...asked.filter((l) => l.blocked).flatMap((l) => l.differences.map((d) => d.key)));
  return { lines: asked, detected, profile, open, unlisted, linkNames: link_names ?? {} };
}

// What a line needs, so that every level has its own name and no type loses its level unasked.
function relate(lines: readonly ReviewLine[], profile: Profile): void {
  const levels = lines.filter((l) => l.differences[0].part === 'level');
  for (const line of lines) {
    const d = line.differences[0];
    if (line.uses) line.blocked = { by: 'items' };
    else if (d.part === 'type' && d.kind !== 'gone' && d.into === undefined)
      line.needs = levels.filter((l) => has(l.differences[0].types ?? [], d.name)).map((l) => l.key);
    else if (d.part === 'level' && d.kind === 'gone') {
      const types = profile.levels.find((l) => l.name === d.profile)?.types ?? [];
      const moves = types.map((t) =>
        lines.find((l) => l.differences.some((x) => x.part === 'type' && same(x.name, t))),
      );
      const stay = types.filter((_, i) => !moves[i]);
      if (stay.length > 0) line.blocked = { by: 'types', types: stay };
      else line.needs = [...new Set(moves.flatMap((l) => l?.key ?? []))];
    } else if (d.part === 'level') {
      const name = d.process ?? '';
      const holder = profile.levels.find((l) => l.name !== d.profile && same(l.name, name));
      const frees = holder && levels.find((l) => l.differences[0].profile === holder.name);
      const twin = levels.slice(0, levels.indexOf(line)).some((l) => same(l.differences[0].process ?? '', name));
      if ((holder && !frees) || twin) line.blocked = { by: 'name' };
      else if (frees) line.needs = [frees.key];
    }
  }
  const isBlocked = (key: string): boolean => lines.some((l) => l.key === key && l.blocked);
  for (let more = true; more;) {
    more = false;
    for (const l of lines) {
      const key = l.blocked ? undefined : l.needs.find(isBlocked);
      if (!key) continue;
      l.blocked = { by: 'line', key };
      more = true;
    }
  }
}

const without = (list: readonly string[], name: string): string[] => list.filter((x) => !same(x, name));

function withState(p: Profile, detected: Profile, d: ProcessDifference): Profile {
  const own = named(p.types, d.type ?? '');
  if (!own) return p;
  const theirs = named(named(detected.types, own.name)?.states ?? [], d.name);
  const category = d.process as StateDef['category'];
  let states = own.states;
  if (d.kind === 'gone') states = states.filter((s) => !same(s.name, d.name));
  else if (named(states, d.name)) states = states.map((s) => (same(s.name, d.name) ? { ...s, category } : s));
  else states = [...states, { name: d.name, color: theirs?.color ?? '', category }];
  const next = { ...p, types: p.types.map((t) => (t === own ? { ...t, states } : t)) };
  if (next.types.some((t) => named(t.states, d.name))) return next;
  return {
    ...next,
    blocked_states: without(p.blocked_states, d.name),
    hidden_states: without(p.hidden_states, d.name),
  };
}

/** The draft after the review: exactly the picked lines applied. Every line shown counts as reviewed. */
export function applyReview({ lines, detected, profile, open, unlisted }: Review, keys: Iterable<string>): Profile {
  const now = detected.starting_point ?? { types: [] };
  const picked = closed(lines, keys);
  const chosen = lines.filter((l) => picked.has(l.key));
  let p = profile;

  // By object, because names change here and a new level can get the old name of another.
  let levels = profile.levels.map((l) => ({ ...l, types: [...l.types] }));
  const own = new Map(profile.levels.map((l, i) => [l.name, levels[i]]));
  const added = new Map<ReviewLine, Level>();
  const put = (type: string, to?: Level): void => {
    const theirs = named(detected.types, type);
    // Its states are lines of their own.
    if (theirs && !named(p.types, type) && !levelOf(profile, type)) p = { ...p, types: [...p.types, theirs] };
    for (const l of levels) l.types = without(l.types, type);
    to?.types.push(named(p.types, type)?.name ?? type);
  };
  const position = ({ differences: [d] }: ReviewLine): number =>
    (now.levels ?? []).findIndex((l) => l.name === d.name && (d.types ?? []).every((t) => has(l.types, t)));
  // From the lowest up: two missing levels can have the same one above them.
  for (const line of chosen.filter((l) => l.differences[0].types).sort((a, b) => position(b) - position(a))) {
    const { name, below, id } = line.differences[0];
    const level: Level = { name, types: [], ...(id ? { id } : {}) };
    levels.splice(levels.findIndex((l) => l === own.get(below ?? '')) + 1, 0, level);
    added.set(line, level);
    for (const t of line.brings) put(t, level);
  }

  for (const line of chosen.filter((l) => !added.has(l)))
    for (const d of line.differences) {
      const value = d.process ?? '';
      const gone = d.kind === 'gone';
      const level = own.get(d.profile ?? '');
      if (d.part === 'level') {
        if (gone) levels = levels.filter((l) => l !== level);
        else if (level) level.name = value;
      } else if (d.part === 'type' && gone) {
        for (const l of levels) l.types = without(l.types, d.name);
        p = {
          ...p,
          types: p.types.filter((t) => !same(t.name, d.name)),
          dependency_types: without(p.dependency_types, d.name),
          hidden_types: without(p.hidden_types, d.name),
        };
      } else if (d.part === 'type') {
        const target = [...added].find(([l]) => line.needs.includes(l.key))?.[1];
        put(d.name, d.into === undefined ? target : own.get(d.into));
      } else if (d.part === 'state') p = withState(p, detected, d);
      else if (d.part === 'link') {
        const dependencies = [...p.links.dependencies, { forward: d.name, reverse: value }];
        p = { ...p, links: { ...p.links, dependencies } };
      } else {
        // Not `setField` for a gone one: it would note that a person does not want the field.
        p = gone ? { ...p, fields: { ...p.fields, [d.name]: null } } : setField(p, d.name as OptionalField, value);
      }
    }

  const start = reviewedStart(now, profile, new Set(open));
  // A field whose line is open was not asked about, unless it was before.
  const waits = new Set(
    lines.flatMap((l) => l.differences.flatMap((d) => (d.part === 'field' && open.includes(d.key) ? d.name : []))),
  );
  const isAsked = (k: string, v: string): boolean =>
    !waits.has(k) || profile.starting_point?.fields?.[unlistedKey(k)] === v;
  const kept = Object.entries(unlisted).filter(([k, v]) => p.fields[k as OptionalField] === v && isAsked(k, v));
  const known = Object.fromEntries(kept.map(([k, v]) => [unlistedKey(k), v]));
  return {
    ...p,
    levels,
    origin: chosen.length > 0 ? { kind: 'edited' } : p.origin,
    starting_point: start && kept.length > 0 ? { ...start, fields: { ...start.fields, ...known } } : start,
  };
}
