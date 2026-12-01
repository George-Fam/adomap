import type { Profile } from '../../api/generated/Profile';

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

/** Parses pasted JSON; throws an Error with a readable message when the shape is wrong. */
export function parseProfile(text: string): Profile {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error('Not valid JSON.');
  }
  const o = v as Partial<Profile> | null;
  const ok =
    typeof o === 'object' &&
    o !== null &&
    typeof o.name === 'string' &&
    Array.isArray(o.levels) &&
    Array.isArray(o.types) &&
    Array.isArray(o.hidden_types) &&
    Array.isArray(o.hidden_states) &&
    typeof o.links === 'object' &&
    o.links !== null &&
    typeof o.fields === 'object' &&
    o.fields !== null &&
    typeof o.wiql_filter === 'string';
  if (!ok) throw new Error('This JSON is not an adomap profile.');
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
