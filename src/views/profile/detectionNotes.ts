import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { NoteKind } from '../../api/generated/NoteKind';
import type { NoteTarget } from '../../api/generated/NoteTarget';
import type { Profile } from '../../api/generated/Profile';
import { isDeclined, type OptionalField } from './profileEdit';

/**
 * How the Profile dialog sorts the notes of "Detect process": a summary line, what needs a look
 * (warnings), what the profile still leaves empty and the user sets by hand, and the rest as
 * details. Pure: the dialog draws it and jumps to the fields.
 */

/** A part of the profile editor a note or a row leads to. */
export type Section = 'levels' | 'types' | 'states' | 'links' | 'fields';

export interface Target {
  section: Section;
  /** An optional field input under Fields. */
  field?: OptionalField;
  /** A checkbox column of the types or states table. */
  column?: 'blocked' | 'external';
}

/** Something detection never sets, still empty in the profile being edited. */
export interface UnsetRow {
  id: string;
  label: string;
  target: Target;
  /** Reference names to offer for the field (`reasonSuggestions`), never chosen for the user. */
  suggestions?: string[];
  /** State or type names to offer for the checkbox column (`customNames`), never ticked for the user. */
  picks?: string[];
}

/** The custom states and types of the project, to offer for the blocked and external columns. */
export interface CustomNames {
  states: string[];
  types: string[];
}

/**
 * The states and types of `p` that no preset knows (presets are data: the stock processes), in
 * profile order, without the hidden ones: a custom state such as a "Blocked" one, a custom type
 * standing for outside work. Offered for the blocked states and the dependency types, never
 * chosen. None when the presets could not be read (`presets` empty).
 */
export function customNames(p: Profile, presets: readonly Profile[]): CustomNames {
  if (presets.length === 0) return { states: [], types: [] };
  const stockTypes = new Set(presets.flatMap((x) => x.types.map((t) => t.name)));
  const stockStates = new Set(presets.flatMap((x) => x.types.flatMap((t) => t.states.map((s) => s.name))));
  const states = [...new Set(p.types.flatMap((t) => t.states.map((s) => s.name)))].filter(
    (s) => !stockStates.has(s) && !p.hidden_states.includes(s),
  );
  const types = p.types.map((t) => t.name).filter((t) => !stockTypes.has(t) && !p.hidden_types.includes(t));
  return { states, types };
}

/** A note's kind; a note from an older host without one reads as `info`. */
export function noteKind(n: DetectionNote): NoteKind {
  return (n.kind as NoteKind | undefined) ?? 'info';
}

/** A note's targets; a note from an older host without them is about no part. */
const noteTargets = (n: DetectionNote): readonly NoteTarget[] => (n.targets as NoteTarget[] | undefined) ?? [];

/** The part of the editor a note target names. */
export function toTarget(t: NoteTarget): Target {
  switch (t.part) {
    case 'blocked_states':
      return { section: 'states', column: 'blocked' };
    case 'dependency_types':
      return { section: 'types', column: 'external' };
    case 'field':
      return { section: 'fields', field: t.field };
    default:
      return { section: t.part };
  }
}

/** An optional field still empty and not left empty on purpose. */
const fieldUnset = (p: Profile, key: OptionalField): boolean => p.fields[key] === null && !isDeclined(p, key);

/**
 * The custom text fields of the project (`Detection.custom_text_fields`, decided by the host from
 * the field metadata) to suggest for the blocked reason: in their order, without those the profile
 * already maps to another field.
 */
export function reasonSuggestions(p: Profile, customText: readonly string[], key: string = 'blocked_reason'): string[] {
  const used = new Set(
    Object.entries(p.fields)
      .filter(([k, v]) => k !== key && typeof v === 'string')
      .map(([, v]) => v as string),
  );
  return [...new Set(customText)].filter((r) => !used.has(r));
}

/**
 * What the profile leaves empty that the user sets by hand: the blocked states, the blocked reason
 * and external owner fields, the dependency types, and the points and priority fields. Each row
 * goes once it is set (a field left empty on purpose counts as set). The blocked reason row offers
 * the project's custom text fields (`customText`, see `reasonSuggestions`); the blocked states and
 * dependency types rows offer the custom states and types (`custom`, see `customNames`). The blocked flag field
 * has no row: most processes have none, and detection sets it when the server has the stock one.
 */
export function unsetRows(
  p: Profile,
  customText: readonly string[] = [],
  custom: CustomNames = { states: [], types: [] },
): UnsetRow[] {
  const rows: UnsetRow[] = [];
  const hasStates = p.types.some((t) => t.states.length > 0);
  if (hasStates && p.blocked_states.length === 0)
    rows.push({
      id: 'blocked_states',
      label: 'Which states mean blocked',
      target: { section: 'states', column: 'blocked' },
      picks: custom.states,
    });
  if (fieldUnset(p, 'blocked_reason'))
    rows.push({
      id: 'blocked_reason',
      label: 'The field that holds the blocked reason',
      target: { section: 'fields', field: 'blocked_reason' },
      suggestions: reasonSuggestions(p, customText),
    });
  if (fieldUnset(p, 'external_owner'))
    rows.push({
      id: 'external_owner',
      label: 'The field that holds the external owner',
      target: { section: 'fields', field: 'external_owner' },
      suggestions: reasonSuggestions(p, customText, 'external_owner'),
    });
  if (p.types.length > 0 && p.dependency_types.length === 0)
    rows.push({
      id: 'dependency_types',
      label: 'Which types stand for work outside the team',
      target: { section: 'types', column: 'external' },
      picks: custom.types,
    });
  if (fieldUnset(p, 'points'))
    rows.push({ id: 'points', label: 'The points field', target: { section: 'fields', field: 'points' } });
  if (fieldUnset(p, 'priority'))
    rows.push({ id: 'priority', label: 'The priority field', target: { section: 'fields', field: 'priority' } });
  return rows;
}

/**
 * The part of the editor a warning is about (its first target), or null when it names none: the
 * dialog then only expands the note.
 */
export function reviewTarget(n: DetectionNote): Target | null {
  const t = noteTargets(n)[0];
  return t ? toTarget(t) : null;
}

/** The note targets the `unsetRows` stand for. */
const ROW_TARGET = (t: NoteTarget): boolean =>
  t.part === 'blocked_states' ||
  t.part === 'dependency_types' ||
  (t.part === 'field' && ['blocked_reason', 'external_owner', 'points', 'priority'].includes(t.field));

/**
 * Whether a `not_detected` note is only about the `unsetRows` (blocked states or reason, external
 * owner, dependency types, the points or priority field): those rows stand for it. Any other one
 * (e.g. date fields, dependency link types) goes to the details.
 */
export function coveredByRows(n: DetectionNote): boolean {
  const targets = noteTargets(n);
  return targets.length > 0 && targets.every(ROW_TARGET);
}

export interface SortedNotes {
  warnings: DetectionNote[];
  /** Info notes and `not_detected` notes no row stands for, in their order. */
  details: DetectionNote[];
}

export function sortNotes(notes: readonly DetectionNote[]): SortedNotes {
  const warnings: DetectionNote[] = [];
  const details: DetectionNote[] = [];
  for (const n of notes) {
    const k = noteKind(n);
    if (k === 'warning') warnings.push(n);
    else if (k === 'info' || !coveredByRows(n)) details.push(n);
  }
  return { warnings, details };
}

const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/**
 * "Detected from the server, closest to Agile: 4 levels, 9 types, a points field, 1 dependency
 * link type." From the detected profile and the closest preset's name, in plain words (no
 * reference names).
 */
export function summaryLine(p: Profile, closestPreset: string | null = null): string {
  const shown = p.types.filter((t) => !p.hidden_types.includes(t.name)).length;
  const types =
    shown === p.types.length ? count(p.types.length, 'type') : `${count(shown, 'type')} shown of ${p.types.length}`;
  const parts = [
    count(p.levels.length, 'level'),
    types,
    p.fields.points ? 'a points field' : 'no points field',
    count(p.links.dependencies.length, 'dependency link type'),
  ];
  const closest = closestPreset ? `, closest to ${closestPreset}` : '';
  return `Detected from the server${closest}: ${parts.join(', ')}.`;
}
