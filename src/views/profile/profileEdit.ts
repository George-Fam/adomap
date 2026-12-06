import type { Profile } from '../../api/generated/Profile';
import type { StateCategory } from '../../api/generated/StateCategory';

/** Pure profile edits. Each returns a new profile marked as edited. */
const edited = (p: Profile): Profile => ({ ...p, origin: { kind: 'edited' } });

export function renameLevel(p: Profile, i: number, name: string): Profile {
  return edited({ ...p, levels: p.levels.map((l, k) => (k === i ? { ...l, name } : l)) });
}

export function moveLevel(p: Profile, i: number, delta: -1 | 1): Profile {
  const j = i + delta;
  if (j < 0 || j >= p.levels.length) return p;
  const levels = [...p.levels];
  const a = levels[i];
  const b = levels[j];
  if (!a || !b) return p;
  levels[i] = b;
  levels[j] = a;
  return edited({ ...p, levels });
}

export function addLevel(p: Profile): Profile {
  return edited({ ...p, levels: [...p.levels, { name: `Level ${p.levels.length + 1}`, types: [] }] });
}

/** Only empty levels can be removed, so no type is lost. */
export function removeLevel(p: Profile, i: number): Profile {
  if (p.levels[i]?.types.length !== 0) return p;
  return edited({ ...p, levels: p.levels.filter((_, k) => k !== i) });
}

/** Moves a type to level `to` (a type is in at most one level); `null` unassigns it. */
export function moveType(p: Profile, type: string, to: number | null): Profile {
  const levels = p.levels.map((l, k) => {
    const rest = l.types.filter((t) => t !== type);
    return { ...l, types: k === to ? [...rest, type] : rest };
  });
  return edited({ ...p, levels });
}

export function unassignedTypes(p: Profile): string[] {
  const used = new Set(p.levels.flatMap((l) => l.types));
  return p.types.map((t) => t.name).filter((n) => !used.has(n));
}

export function allStateNames(p: Profile): string[] {
  return [...new Set(p.types.flatMap((t) => t.states.map((s) => s.name)))];
}

const toggle = (list: string[], v: string, on: boolean): string[] =>
  on ? (list.includes(v) ? list : [...list, v]) : list.filter((x) => x !== v);

export function setTypeHidden(p: Profile, type: string, hidden: boolean): Profile {
  return edited({ ...p, hidden_types: toggle(p.hidden_types, type, hidden) });
}

export function setStateHidden(p: Profile, state: string, hidden: boolean): Profile {
  return edited({ ...p, hidden_states: toggle(p.hidden_states, state, hidden) });
}

export function setBlockedState(p: Profile, state: string, on: boolean): Profile {
  return edited({ ...p, blocked_states: toggle(p.blocked_states, state, on) });
}

export function setDependencyType(p: Profile, type: string, on: boolean): Profile {
  return edited({ ...p, dependency_types: toggle(p.dependency_types, type, on) });
}

/** Field map entries the user may leave empty (`null`). */
export type OptionalField =
  | 'priority'
  | 'points'
  | 'blocked_reason'
  | 'external_owner'
  | 'changed_date'
  | 'state_change_date'
  | 'closed_date'
  | 'target_date'
  | 'backlog_rank';

export const OPTIONAL_FIELDS: readonly OptionalField[] = [
  'priority',
  'points',
  'blocked_reason',
  'external_owner',
  'changed_date',
  'state_change_date',
  'closed_date',
  'target_date',
  'backlog_rank',
];

export function setField(p: Profile, key: OptionalField, value: string): Profile {
  return edited({ ...p, fields: { ...p.fields, [key]: value.trim() === '' ? null : value.trim() } });
}

export function setFilter(p: Profile, wiql_filter: string): Profile {
  return edited({ ...p, wiql_filter });
}

export function setName(p: Profile, name: string): Profile {
  return edited({ ...p, name });
}

export const STATE_CATEGORIES: readonly StateCategory[] = [
  'proposed',
  'in_progress',
  'resolved',
  'completed',
  'removed',
];

export function setParentLink(p: Profile, parent: string): Profile {
  return edited({ ...p, links: { ...p.links, parent } });
}

export function setDependencyLink(p: Profile, i: number, key: 'forward' | 'reverse', value: string): Profile {
  const dependencies = p.links.dependencies.map((d, k) => (k === i ? { ...d, [key]: value } : d));
  return edited({ ...p, links: { ...p.links, dependencies } });
}

export function addDependencyLink(p: Profile): Profile {
  return edited({ ...p, links: { ...p.links, dependencies: [...p.links.dependencies, { forward: '', reverse: '' }] } });
}

export function removeDependencyLink(p: Profile, i: number): Profile {
  return edited({ ...p, links: { ...p.links, dependencies: p.links.dependencies.filter((_, k) => k !== i) } });
}

const mapState = (
  p: Profile,
  t: number,
  fn: (s: Profile['types'][number]['states'], t: Profile['types'][number]) => Profile['types'][number]['states'],
): Profile => edited({ ...p, types: p.types.map((d, k) => (k === t ? { ...d, states: fn(d.states, d) } : d)) });

/** Renames a state; the name in the hidden and blocked lists follows when no other type uses the old name. */
export function renameState(p: Profile, t: number, s: number, name: string): Profile {
  const old = p.types[t]?.states[s]?.name;
  if (old === undefined) return p;
  const next = mapState(p, t, (states) => states.map((d, k) => (k === s ? { ...d, name } : d)));
  if (allStateNames(next).includes(old)) return next;
  const swap = (l: string[]): string[] => l.map((x) => (x === old ? name : x));
  return { ...next, hidden_states: swap(next.hidden_states), blocked_states: swap(next.blocked_states) };
}

export function setStateCategory(p: Profile, t: number, s: number, category: StateCategory): Profile {
  return mapState(p, t, (states) => states.map((d, k) => (k === s ? { ...d, category } : d)));
}

export function addState(p: Profile, t: number): Profile {
  return mapState(p, t, (states) => [...states, { name: '', category: 'proposed', color: '' }]);
}

export function removeState(p: Profile, t: number, s: number): Profile {
  return mapState(p, t, (states) => states.filter((_, k) => k !== s));
}

const CORE_FIELDS = ['id', 'project', 'title', 'item_type', 'state', 'iteration', 'tags', 'assignee'] as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

/** Throws naming the first bad path, e.g. `types[1].states[0].category`. */
function validate(o: unknown): asserts o is Profile {
  const bad = (path: string, want: string): never => {
    throw new Error(`Invalid profile: ${path} must be ${want}.`);
  };
  if (!isObj(o)) throw new Error('This JSON is not an adomap profile.');
  if (o.format !== 1) bad('format', 'the number 1');
  if (!isStr(o.name)) bad('name', 'a string');
  if (!isStr(o.wiql_filter)) bad('wiql_filter', 'a string');
  for (const k of ['hidden_types', 'hidden_states'] as const) {
    if (!Array.isArray(o[k])) bad(k, 'an array');
  }
  if (!Array.isArray(o.levels)) return bad('levels', 'an array');
  o.levels.forEach((l: unknown, i) => {
    if (!isObj(l)) return bad(`levels[${i}]`, 'an object');
    if (!isStr(l.name)) bad(`levels[${i}].name`, 'a string');
    if (!Array.isArray(l.types) || !l.types.every(isStr)) bad(`levels[${i}].types`, 'an array of strings');
  });
  if (!Array.isArray(o.types)) return bad('types', 'an array');
  o.types.forEach((t: unknown, i) => {
    if (!isObj(t)) return bad(`types[${i}]`, 'an object');
    if (!isStr(t.name)) bad(`types[${i}].name`, 'a string');
    if (!Array.isArray(t.states)) return bad(`types[${i}].states`, 'an array');
    t.states.forEach((s: unknown, j) => {
      const at = `types[${i}].states[${j}]`;
      if (!isObj(s)) return bad(at, 'an object');
      if (!isStr(s.name)) bad(`${at}.name`, 'a string');
      if (!STATE_CATEGORIES.includes(s.category as StateCategory)) {
        bad(`${at}.category`, `one of ${STATE_CATEGORIES.join(', ')}`);
      }
    });
  });
  if (!isObj(o.links)) return bad('links', 'an object');
  if (!isStr(o.links.parent)) bad('links.parent', 'a string');
  const deps = o.links.dependencies;
  if (!Array.isArray(deps)) return bad('links.dependencies', 'an array');
  deps.forEach((d: unknown, i) => {
    if (!isObj(d)) return bad(`links.dependencies[${i}]`, 'an object');
    if (!isStr(d.forward)) bad(`links.dependencies[${i}].forward`, 'a string');
    if (!isStr(d.reverse)) bad(`links.dependencies[${i}].reverse`, 'a string');
  });
  if (!isObj(o.fields)) return bad('fields', 'an object');
  for (const k of CORE_FIELDS) if (!isStr(o.fields[k])) bad(`fields.${k}`, 'a string');
}

/** Parses pasted JSON; throws an Error with a readable message naming the bad path. */
export function parseProfile(text: string): Profile {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error('Not valid JSON.');
  }
  validate(v);
  const o = v;
  // Profiles written before the optional fields and lists existed: fill them as the backend does.
  const fields = { ...(o.fields as Profile['fields']) };
  for (const k of OPTIONAL_FIELDS) {
    const v: unknown = fields[k];
    fields[k] = typeof v === 'string' && v.trim() !== '' ? v : null;
  }
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
  return edited({
    ...(o as Profile),
    fields,
    blocked_states: list(o.blocked_states),
    dependency_types: list(o.dependency_types),
  });
}
