import type { Profile } from '../../api/generated/Profile';
import { tidyDeclined } from '../../domain/profileUpgrade';
import { isDeclined, OPTIONAL_FIELDS, type OptionalField } from './profileEdit';

/**
 * "Detect process" over a profile the user already has: detection fills what the profile leaves
 * unset and adds what is new on the server, and what the user set stays, as long as the server
 * still has it. Pure: the dialog shows the result's lines with the detection notes.
 *
 * - Name, id and process: the profile's (detection's name only for a profile without one).
 * - Types and states: the server's (detection's list). A state category the profile sets
 *   differently for a type and state the server still has stays.
 * - Hidden and external types, hidden and blocked states: the profile's choice for the types and
 *   states it already knew and the server still has; detection's for new ones. A blocked state or
 *   an external type the server no longer has is dropped, with a line.
 * - Levels: the profile's while every type they name is still on the server; a new type goes to
 *   the level of the same name as detection's, else to the level holding most of the other types
 *   of detection's level, else to no level (with a line). Levels naming a type the server no
 *   longer has: detection's, with a line.
 * - Links: the profile's parent link (detection's when empty); the profile's dependency link
 *   types, plus the ones detection found that it lacks. Not checked against the server.
 * - System fields: the profile's (detection's when empty), not checked.
 * - Optional fields: a field the profile names stays when the server lists it (or detection names
 *   it too); one the server no longer lists is cleared (or takes detection's), with a line; when
 *   the fields could not be listed, the profile's stay unchecked, with a line. A field left empty
 *   on purpose stays empty. Any other empty field takes detection's.
 */

export interface MergeResult {
  profile: Profile;
  /** What the profile kept against detection, in plain words ("blocked states"). */
  kept: string[];
  /** What detection added to the profile ("types Spike, External Dependency"). */
  added: string[];
  /** What changed against the profile's own settings, one sentence each. */
  notes: string[];
}

/** Optional fields in plain words, for the result lines. */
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

/**
 * For each name `det` has: the profile's choice (`mine`) when the profile already knew the name,
 * detection's (`theirs`) otherwise. In `det` order.
 */
function choose(names: readonly string[], known: Set<string>, mine: readonly string[], theirs: readonly string[]) {
  return names.filter((n) => (known.has(n) ? mine.includes(n) : theirs.includes(n)));
}

/** The profile's levels with the new types placed, or detection's when they name a type the server lacks. */
function mergeLevels(base: Profile, det: Profile, newTypes: readonly string[], notes: string[]): Profile['levels'] {
  const onServer = new Set(det.types.map((t) => t.name));
  const named = base.levels.flatMap((l) => l.types);
  if (base.levels.length === 0 || named.length === 0) return det.levels;
  const gone = named.filter((t) => !onServer.has(t));
  if (gone.length > 0) {
    notes.push(
      `Your levels name ${plural(gone.length, 'a type', 'types')} the server no longer has (${gone.join(', ')}): the detected levels are used.`,
    );
    return det.levels;
  }
  const levels = base.levels.map((l) => ({ ...l, types: [...l.types] }));
  for (const t of newTypes) {
    const theirs = det.levels.find((l) => l.types.includes(t));
    if (!theirs) continue;
    let at = levels.findIndex((l) => l.name === theirs.name);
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
    else notes.push(`The new type ${t} is on no level of yours: set its level under Types.`);
  }
  return levels;
}

/**
 * `det` (a new detection) merged into `base` (the profile being edited), and what changed.
 * `serverFields`: the reference names the server lists (`Detection.server_fields`); empty when
 * unknown.
 */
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

  // Types and states from the server; the categories the profile set stay.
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
  if (JSON.stringify(levels) !== JSON.stringify(det.levels)) kept.push('levels');

  const hidden_types = choose(typeNames, baseTypes, base.hidden_types, det.hidden_types);
  if (!sameSet(hidden_types, det.hidden_types)) kept.push('hidden types');
  const dependency_types = choose(typeNames, baseTypes, base.dependency_types, det.dependency_types);
  if (!sameSet(dependency_types, det.dependency_types)) kept.push('external types');
  const goneTypes = base.dependency_types.filter((t) => !typeNames.includes(t));
  if (goneTypes.length > 0)
    notes.push(
      `The server no longer has ${plural(goneTypes.length, 'the external type', 'the external types')} ${goneTypes.join(', ')}: unticked.`,
    );

  const hidden_states = choose(detStates, baseStates, base.hidden_states, det.hidden_states);
  if (!sameSet(hidden_states, det.hidden_states)) kept.push('hidden states');
  const blocked_states = choose(detStates, baseStates, base.blocked_states, det.blocked_states);
  if (!sameSet(blocked_states, det.blocked_states)) kept.push('blocked states');
  const goneStates = base.blocked_states.filter((s) => !detStates.includes(s));
  if (goneStates.length > 0)
    notes.push(
      `The server no longer has ${plural(goneStates.length, 'the blocked state', 'the blocked states')} ${goneStates.join(', ')}: unticked.`,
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

  // Fields. System fields are not checked: the server's field list may leave some out.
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
        notes.push(`The server no longer lists the ${words} field ${b}: ${d ? `it is now ${d}` : 'cleared'}.`);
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
  if (unchecked) notes.push('The server did not list its fields: your field names are kept unchecked.');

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
  };
  return { profile, kept, added, notes };
}

/** "Kept your settings: name, blocked states. Added: fields target date, changed date." or null. */
export function mergeLine(r: Pick<MergeResult, 'kept' | 'added'>): string | null {
  const parts: string[] = [];
  if (r.kept.length > 0) parts.push(`Kept your settings: ${r.kept.join(', ')}.`);
  if (r.added.length > 0) parts.push(`Added: ${r.added.join('; ')}.`);
  return parts.length > 0 ? parts.join(' ') : null;
}
