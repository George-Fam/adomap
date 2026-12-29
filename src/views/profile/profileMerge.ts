import type { Profile } from '../../api/generated/Profile';
import { tidyDeclined } from '../../domain/profileUpgrade';
import { isDeclined, OPTIONAL_FIELDS, type OptionalField } from './profileEdit';

export interface MergeResult {
  profile: Profile;
  kept: string[];
  added: string[];
  notes: string[];
}

const FIELD_WORDS: Record<OptionalField, string> = {
  priority: 'priority',
  points: 'points',
  blocked_reason: 'blocked reason',
  blocked_flag: 'blocked flag',
  external_owner: 'external owner',
  changed_date: 'changed date',
  state_change_date: 'state change date',
  activated_date: 'activated date',
  closed_date: 'closed date',
  target_date: 'target date',
  backlog_rank: 'backlog rank',
  area_path: 'area path',
};

const plural = (n: number, one: string, many = `${one}s`): string => (n === 1 ? one : many);
const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((x) => b.includes(x)) && b.every((x) => a.includes(x));
const stateNames = (p: Profile): Set<string> => new Set(p.types.flatMap((t) => t.states.map((s) => s.name)));

function choose(names: readonly string[], known: Set<string>, mine: readonly string[], theirs: readonly string[]) {
  return names.filter((n) => (known.has(n) ? mine.includes(n) : theirs.includes(n)));
}

const levelsText = (levels: Profile['levels']): string => JSON.stringify(levels.map((l) => [l.name, l.types]));

function mergeLevels(base: Profile, det: Profile, newTypes: readonly string[], notes: string[]): Profile['levels'] {
  const onServer = new Set(det.types.map((t) => t.name));
  const named = base.levels.flatMap((l) => l.types);
  if (base.levels.length === 0 || named.length === 0) return det.levels;
  const gone = named.filter((t) => !onServer.has(t));
  if (gone.length > 0) {
    notes.push(
      `Your levels include ${plural(gone.length, 'a type', 'types')} no longer on the server (${gone.join(', ')}). Detected levels are used instead.`,
    );
    return det.levels;
  }
  const levels = base.levels.map((l) => {
    // Profiles from before level ids take them by name.
    const byName = det.levels.find((d) => d.name === l.name)?.id;
    const id = l.id ?? (base.levels.some((b) => b.id === byName) ? undefined : byName);
    return { ...l, types: [...l.types], ...(id ? { id } : {}) };
  });
  for (const t of newTypes) {
    const theirs = det.levels.find((l) => l.types.includes(t));
    if (!theirs) continue;
    let at = levels.findIndex((l) => l.id !== undefined && l.id === theirs.id);
    if (at < 0) at = levels.findIndex((l) => l.name === theirs.name);
    if (at < 0) {
      const others = theirs.types.filter((x) => x !== t);
      let best = 0;
      levels.forEach((l, i) => {
        const n = l.types.filter((x) => others.includes(x)).length;
        if (n > best) [best, at] = [n, i];
      });
    }
    const level = levels[at];
    if (level) level.types.push(t);
    else notes.push(`New type ${t} is not assigned to a level. Set its level under Types.`);
  }
  return levels;
}

export function mergeDetected(base: Profile, det: Profile, serverFields: readonly string[]): MergeResult {
  const kept: string[] = [];
  const added: string[] = [];
  const notes: string[] = [];

  const baseTypes = new Set(base.types.map((t) => t.name));
  const typeNames = det.types.map((t) => t.name);
  const newTypes = typeNames.filter((t) => !baseTypes.has(t));
  const baseStates = stateNames(base);
  const detStates = [...stateNames(det)];
  const newStates = detStates.filter((s) => !baseStates.has(s));

  let categories = false;
  const types = det.types.map((t) => {
    const mine = base.types.find((x) => x.name === t.name);
    return {
      ...t,
      states: t.states.map((s) => {
        const c = mine?.states.find((x) => x.name === s.name)?.category;
        if (!c || c === s.category) return s;
        categories = true;
        return { ...s, category: c };
      }),
    };
  });

  const name = base.name.trim() ? base.name : det.name;
  if (name !== det.name) kept.push('name');

  const levels = mergeLevels(base, det, newTypes, notes);
  if (levelsText(levels) !== levelsText(det.levels)) kept.push('levels');

  const hidden_types = choose(typeNames, baseTypes, base.hidden_types, det.hidden_types);
  if (!sameSet(hidden_types, det.hidden_types)) kept.push('hidden types');
  const dependency_types = choose(typeNames, baseTypes, base.dependency_types, det.dependency_types);
  if (!sameSet(dependency_types, det.dependency_types)) kept.push('external types');
  const goneTypes = base.dependency_types.filter((t) => !typeNames.includes(t));
  if (goneTypes.length > 0)
    notes.push(
      `The server no longer has ${plural(goneTypes.length, 'the external type', 'the external types')} ${goneTypes.join(', ')}. Cleared.`,
    );

  const hidden_states = choose(detStates, baseStates, base.hidden_states, det.hidden_states);
  if (!sameSet(hidden_states, det.hidden_states)) kept.push('hidden states');
  const blocked_states = choose(detStates, baseStates, base.blocked_states, det.blocked_states);
  if (!sameSet(blocked_states, det.blocked_states)) kept.push('blocked states');
  const goneStates = base.blocked_states.filter((s) => !detStates.includes(s));
  if (goneStates.length > 0)
    notes.push(
      `The server no longer has ${plural(goneStates.length, 'the blocked state', 'the blocked states')} ${goneStates.join(', ')}. Cleared.`,
    );
  if (categories) kept.push('state categories');

  const parent = base.links.parent.trim() ? base.links.parent : det.links.parent;
  if (parent !== det.links.parent) kept.push('parent link');
  const key = (d: { forward: string; reverse: string }): string => `${d.forward}\n${d.reverse}`;
  const mine = base.links.dependencies.filter((d) => d.forward.trim() || d.reverse.trim());
  const theirs = det.links.dependencies.filter((d) => !mine.some((m) => key(m) === key(d)));
  if (mine.some((m) => !det.links.dependencies.some((d) => key(d) === key(m)))) kept.push('dependency link types');
  if (baseTypes.size > 0 && theirs.length > 0)
    added.push(`${plural(theirs.length, 'dependency link type')} ${theirs.map((d) => d.forward).join(', ')}`);

  // System fields are not checked because the server's field list may omit them.
  const fields = { ...det.fields };
  for (const k of Object.keys(det.fields) as Array<keyof Profile['fields']>) {
    if ((OPTIONAL_FIELDS as readonly string[]).includes(k)) continue;
    const b = base.fields[k];
    if (typeof b === 'string' && b.trim()) (fields as Record<string, string | null>)[k] = b;
  }
  const listed = new Set(serverFields);
  const addedFields: string[] = [];
  let unchecked = false;
  for (const k of OPTIONAL_FIELDS) {
    const b = base.fields[k];
    const d = det.fields[k];
    const words = FIELD_WORDS[k];
    if (b) {
      // Detection naming the same field counts as the server having it (some fields, such as the
      // area path, come from the presets and may be missing from the list).
      if (listed.size > 0 && !listed.has(b) && b !== d) {
        fields[k] = d;
        notes.push(`The server no longer lists the ${words} field ${b}. ${d ? `Switched to ${d}.` : 'Cleared.'}`);
      } else {
        fields[k] = b;
        if (listed.size === 0) unchecked = true;
        if (b !== d) kept.push(`${words} field`);
      }
    } else if (isDeclined(base, k)) {
      fields[k] = null;
      if (d) kept.push(`${words} field left empty`);
    } else if (d) {
      fields[k] = d;
      addedFields.push(words);
    }
  }
  if (unchecked) notes.push('The server did not list its fields. Your field names were kept without verification.');

  if (baseTypes.size > 0) {
    if (newTypes.length > 0) added.push(`${plural(newTypes.length, 'type')} ${newTypes.join(', ')}`);
    if (newStates.length > 0) added.push(`${plural(newStates.length, 'state')} ${newStates.join(', ')}`);
  }
  if (addedFields.length > 0) added.push(`${plural(addedFields.length, 'field')} ${addedFields.join(', ')}`);

  const profile: Profile = {
    ...det,
    id: base.id,
    name,
    origin: kept.length > 0 || notes.length > 0 ? { kind: 'edited' } : det.origin,
    process_template_id: base.process_template_id || det.process_template_id,
    levels,
    types,
    hidden_types,
    hidden_states,
    links: { parent, dependencies: [...mine, ...theirs] },
    fields,
    blocked_states,
    dependency_types,
    declined_fields: tidyDeclined(base.declined_fields, fields),
    // Keep the old starting point: this merge hides some differences, and anything in the
    // starting point that the profile lacks counts as removed by a person.
    starting_point: base.starting_point,
  };
  return { profile, kept, added, notes };
}

export function mergeLine(r: Pick<MergeResult, 'kept' | 'added'>): string | null {
  const parts: string[] = [];
  if (r.kept.length > 0) parts.push(`Kept your settings: ${r.kept.join(', ')}.`);
  if (r.added.length > 0) parts.push(`Added: ${r.added.join('; ')}.`);
  return parts.length > 0 ? parts.join(' ') : null;
}
