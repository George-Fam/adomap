import type { OptionalField } from '../../api/generated/OptionalField';
import type { Profile } from '../../api/generated/Profile';
import type { StateCategory } from '../../api/generated/StateCategory';
import { isStr, strings, tidyDeclined, upgradeProfile } from '../../domain/profileUpgrade';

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

// Only empty levels can be removed, so no type is lost.
export function removeLevel(p: Profile, i: number): Profile {
  if (p.levels[i]?.types.length !== 0) return p;
  return edited({ ...p, levels: p.levels.filter((_, k) => k !== i) });
}

export function moveType(p: Profile, type: string, to: number | null): Profile {
  const levels = p.levels.map((l, k) => {
    const rest = l.types.filter((t) => t !== type);
    return { ...l, types: k === to ? [...rest, type] : rest };
  });
  return edited({ ...p, levels });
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

export type { OptionalField };

export const OPTIONAL_FIELDS: readonly OptionalField[] = [
  'priority',
  'points',
  'blocked_reason',
  'blocked_flag',
  'external_owner',
  'changed_date',
  'state_change_date',
  'activated_date',
  'closed_date',
  'target_date',
  'backlog_rank',
  'area_path',
];

// Clearing a field records it in declined_fields so detection will not fill it from the server.
export function setField(p: Profile, key: OptionalField, value: string): Profile {
  const v = value.trim();
  return edited({
    ...p,
    fields: { ...p.fields, [key]: v === '' ? null : v },
    declined_fields: toggle(p.declined_fields, key, v === ''),
  });
}

export const isDeclined = (p: Profile, key: OptionalField): boolean => p.declined_fields.includes(key);

export function presetAreaPathField(p: Profile, presets: readonly Profile[]): string | null {
  const origin = p.origin.kind === 'preset' ? p.origin.id : null;
  const own = presets.find((x) => x.origin.kind === 'preset' && x.origin.id === origin)?.fields.area_path;
  return own || presets.find((x) => x.fields.area_path)?.fields.area_path || null;
}

export function needsAreaPathField(p: Profile, areaPath: string): boolean {
  return areaPath.trim() !== '' && !p.fields.area_path;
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

// The page calls work not begun "not started" everywhere; the stored name stays the server's.
export const categoryWords = (c: string): string => (c === 'proposed' ? 'not started' : c.replace('_', ' '));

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

export function setStateCategory(p: Profile, t: number, s: number, category: StateCategory): Profile {
  const types = p.types.map((d, k) =>
    k === t ? { ...d, states: d.states.map((st, j) => (j === s ? { ...st, category } : st)) } : d,
  );
  return edited({ ...p, types });
}

export function setCategoryByName(p: Profile, name: string, category: StateCategory): Profile {
  const types = p.types.map((d) => ({
    ...d,
    states: d.states.map((st) => (st.name === name ? { ...st, category } : st)),
  }));
  return edited({ ...p, types });
}

// Unknown states count as proposed, so server states missing from the preset are added with their categories.
export function addServerStates(preset: Profile, detected: Profile): Profile {
  const types = preset.types.map((t) => {
    const d = detected.types.find((x) => x.name === t.name);
    const extra = d?.states.filter((s) => !t.states.some((x) => x.name === s.name)) ?? [];
    return extra.length ? { ...t, states: [...t.states, ...extra] } : t;
  });
  const added = detected.types.filter((d) => !preset.types.some((t) => t.name === d.name));
  return { ...preset, types: [...types, ...added] };
}

export interface StateRow {
  name: string;
  uses: Array<{ type: string; t: number; s: number; category: StateCategory }>;
}

export function stateRows(p: Profile): StateRow[] {
  const rows = new Map<string, StateRow>();
  p.types.forEach((d, t) =>
    d.states.forEach((st, s) => {
      const row = rows.get(st.name) ?? { name: st.name, uses: [] };
      row.uses.push({ type: d.name, t, s, category: st.category });
      rows.set(st.name, row);
    }),
  );
  return [...rows.values()];
}

const CORE_FIELDS = ['id', 'project', 'title', 'item_type', 'state', 'iteration', 'tags', 'assignee'] as const;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function validate(o: unknown): asserts o is Profile {
  const bad = (path: string, want: string): never => {
    throw new Error(`Invalid profile: ${path} must be ${want}.`);
  };
  if (!isObj(o)) throw new Error('This JSON is not an adomap profile. Paste a profile exported from adomap.');
  if (o.format !== 1 && o.format !== 2) bad('format', '1 or 2');
  if (!isStr(o.name)) bad('name', 'a string');
  if (o.format === 1 && !isStr(o.wiql_filter)) bad('wiql_filter', 'a string');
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

export interface ParsedProfile {
  profile: Profile;
  // Format 1 stored the project's WIQL filter inside the profile.
  wiqlFilter: string | null;
}

export function parseProfile(text: string): ParsedProfile {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    throw new Error('Invalid JSON. Check the pasted text and try again.');
  }
  validate(v);
  const o = v;
  // Backfill optional fields and lists missing from older profiles to match the backend.
  const fields = { ...(o.fields as Profile['fields']) };
  for (const k of OPTIONAL_FIELDS) {
    const v: unknown = fields[k];
    fields[k] = typeof v === 'string' && v.trim() !== '' ? v : null;
  }
  const { profile: upgraded, wiqlFilter } = upgradeProfile(o);
  const profile = edited({
    ...upgraded,
    id: '',
    fields,
    blocked_states: strings(o.blocked_states),
    dependency_types: strings(o.dependency_types),
    declined_fields: tidyDeclined(strings(o.declined_fields), fields),
  });
  return { profile, wiqlFilter };
}
