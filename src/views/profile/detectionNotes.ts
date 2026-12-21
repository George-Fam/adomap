import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { NoteKind } from '../../api/generated/NoteKind';
import type { NoteTarget } from '../../api/generated/NoteTarget';
import type { Profile } from '../../api/generated/Profile';
import { plural } from '../shared/format';
import { isDeclined, type OptionalField } from './profileEdit';

export type Section = 'levels' | 'types' | 'states' | 'links' | 'fields';

export interface Target {
  section: Section;
  field?: OptionalField;
  column?: 'blocked' | 'external';
}

export interface UnsetRow {
  id: string;
  label: string;
  target: Target;
  suggestions?: string[];
  picks?: string[];
}

export interface CustomNames {
  states: string[];
  types: string[];
}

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

// Older hosts omit kind.
export function noteKind(n: DetectionNote): NoteKind {
  return (n.kind as NoteKind | undefined) ?? 'info';
}

// Older hosts omit targets.
const noteTargets = (n: DetectionNote): readonly NoteTarget[] => (n.targets as NoteTarget[] | undefined) ?? [];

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

const fieldUnset = (p: Profile, key: OptionalField): boolean => p.fields[key] === null && !isDeclined(p, key);

export function reasonSuggestions(p: Profile, customText: readonly string[], key: string = 'blocked_reason'): string[] {
  const used = new Set(
    Object.entries(p.fields)
      .filter(([k, v]) => k !== key && typeof v === 'string')
      .map(([, v]) => v as string),
  );
  return [...new Set(customText)].filter((r) => !used.has(r));
}

// blocked_flag has no row: most processes lack one, and detection sets the stock field when present.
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

export function reviewTarget(n: DetectionNote): Target | null {
  const t = noteTargets(n)[0];
  return t ? toTarget(t) : null;
}

const ROW_TARGET = (t: NoteTarget): boolean =>
  t.part === 'blocked_states' ||
  t.part === 'dependency_types' ||
  (t.part === 'field' && ['blocked_reason', 'external_owner', 'points', 'priority'].includes(t.field));

export function coveredByRows(n: DetectionNote): boolean {
  const targets = noteTargets(n);
  return targets.length > 0 && targets.every(ROW_TARGET);
}

export interface SortedNotes {
  warnings: DetectionNote[];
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

export function summaryLine(p: Profile, closestPreset: string | null = null): string {
  const shown = p.types.filter((t) => !p.hidden_types.includes(t.name)).length;
  const types =
    shown === p.types.length ? plural(p.types.length, 'type') : `${plural(shown, 'type')} shown of ${p.types.length}`;
  const parts = [
    plural(p.levels.length, 'level'),
    types,
    p.fields.points ? 'a points field' : 'no points field',
    plural(p.links.dependencies.length, 'dependency link type'),
  ];
  const closest = closestPreset ? `, closest to ${closestPreset}` : '';
  return `Detected from the server${closest}: ${parts.join(', ')}.`;
}
