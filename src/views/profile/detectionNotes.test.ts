import { describe, expect, it } from 'vitest';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { NoteTarget } from '../../api/generated/NoteTarget';
import type { Profile } from '../../api/generated/Profile';
import { reasonSuggestions, reviewTarget, sortNotes, summaryLine, unsetRows } from './detectionNotes';

const profile = (o: Partial<Profile> = {}, fields: Partial<Profile['fields']> = {}): Profile => ({
  format: 2,
  id: '',
  name: 'T',
  origin: { kind: 'edited' },
  process_template_id: '',
  levels: [{ name: 'L1', types: ['A'] }],
  types: [
    { name: 'A', color: '', states: [{ name: 'S1', category: 'proposed', color: '' }] },
    { name: 'B', color: '', states: [{ name: 'S2', category: 'in_progress', color: '' }] },
  ],
  hidden_types: [],
  hidden_states: [],
  links: { parent: 'p', dependencies: [] },
  fields: {
    id: 'a',
    project: 'b',
    title: 'c',
    item_type: 'd',
    state: 'e',
    iteration: 'f',
    tags: 'g',
    assignee: 'h',
    priority: null,
    points: null,
    blocked_reason: null,
    blocked_flag: null,
    external_owner: null,
    changed_date: null,
    state_change_date: null,
    activated_date: null,
    closed_date: null,
    target_date: null,
    backlog_rank: null,
    area_path: null,
    ...fields,
  },
  blocked_states: [],
  dependency_types: [],
  declined_fields: [],
  ...o,
});

const note = (kind: DetectionNote['kind'], message: string, targets: NoteTarget[] = []): DetectionNote => ({
  severity: kind === 'warning' ? 'warning' : 'info',
  kind,
  message,
  targets,
});

const field = (f: Extract<NoteTarget, { part: 'field' }>['field']): NoteTarget => ({ part: 'field', field: f });

describe('unsetRows', () => {
  it('lists everything left empty, in order', () => {
    expect(unsetRows(profile()).map((r) => r.id)).toEqual([
      'blocked_states',
      'blocked_reason',
      'external_owner',
      'dependency_types',
      'points',
      'priority',
    ]);
  });

  it('drops a row once it is set', () => {
    const p = profile({ blocked_states: ['S2'], dependency_types: ['B'] }, { points: 'x', blocked_reason: 'y' });
    expect(unsetRows(p).map((r) => r.id)).toEqual(['external_owner', 'priority']);
  });

  it('counts a field left empty on purpose as set', () => {
    expect(unsetRows(profile({ declined_fields: ['priority', 'external_owner'] })).map((r) => r.id)).not.toContain(
      'priority',
    );
  });

  it('asks for no state or type when the profile has none', () => {
    const ids = unsetRows(profile({ types: [] })).map((r) => r.id);
    expect(ids).not.toContain('blocked_states');
    expect(ids).not.toContain('dependency_types');
  });

  it('leads each row to its field or column', () => {
    const t = Object.fromEntries(unsetRows(profile()).map((r) => [r.id, r.target]));
    expect(t.blocked_states).toEqual({ section: 'states', column: 'blocked' });
    expect(t.dependency_types).toEqual({ section: 'types', column: 'external' });
    expect(t.points).toEqual({ section: 'fields', field: 'points' });
  });

  it('has no row for an unset blocked flag field', () => {
    expect(unsetRows(profile()).map((r) => r.id)).not.toContain('blocked_flag');
  });

  it('offers the custom text fields on the blocked reason row, choosing none', () => {
    const p = profile();
    const row = unsetRows(p, ['Custom.Why', 'Custom.Notes']).find((r) => r.id === 'blocked_reason');
    expect(row?.suggestions).toEqual(['Custom.Why', 'Custom.Notes']);
    expect(p.fields.blocked_reason).toBeNull();
    expect(unsetRows(p).find((r) => r.id === 'blocked_reason')?.suggestions).toEqual([]);
  });
});

describe('reasonSuggestions', () => {
  it('keeps the order and leaves out fields the profile maps elsewhere', () => {
    const p = profile(
      {},
      { external_owner: 'Custom.Owner', blocked_flag: 'Custom.Stuck', blocked_reason: 'Custom.Why' },
    );
    expect(reasonSuggestions(p, ['Custom.Why', 'Custom.Owner', 'Custom.Notes', 'Custom.Stuck', 'Custom.Why'])).toEqual([
      'Custom.Why',
      'Custom.Notes',
    ]);
  });
});

describe('sortNotes', () => {
  it('splits warnings from details and leaves out what the rows stand for', () => {
    const notes = [
      note('info', 'Levels from the backlog configuration.'),
      note('warning', '1 parent link(s) skip a level: X under Y.', [{ part: 'levels' }]),
      note('not_detected', 'Blocked reason, external owner, blocked states and dependency types are not detected.', [
        field('blocked_reason'),
        field('external_owner'),
        { part: 'blocked_states' },
        { part: 'dependency_types' },
      ]),
      note('not_detected', 'No known points field exists on the server; set it by hand if needed.', [field('points')]),
      note('not_detected', 'No known field on the server for: target date; set them by hand if needed.', [
        field('target_date'),
      ]),
      note('not_detected', 'No dependency links between items on the levels, so no dependency link type is set.', [
        { part: 'links' },
      ]),
      note('not_detected', 'A note about nothing in particular.'),
      note('not_detected', 'No known Yes/No blocked field on the server.', [field('blocked_flag')]),
    ];
    const s = sortNotes(notes);
    expect(s.warnings.map((n) => n.message)).toEqual(['1 parent link(s) skip a level: X under Y.']);
    expect(s.details.map((n) => n.message)).toEqual([
      'Levels from the backlog configuration.',
      'No known field on the server for: target date; set them by hand if needed.',
      'No dependency links between items on the levels, so no dependency link type is set.',
      'A note about nothing in particular.',
      'No known Yes/No blocked field on the server.',
    ]);
  });

  it('reads a note without a kind as info', () => {
    const old = { severity: 'warning', message: 'm' } as unknown as DetectionNote;
    expect(sortNotes([old])).toEqual({ warnings: [], details: [old] });
  });
});

describe('reviewTarget', () => {
  it.each<[NoteTarget, unknown]>([
    [{ part: 'levels' }, { section: 'levels' }],
    [{ part: 'links' }, { section: 'links' }],
    [{ part: 'states' }, { section: 'states' }],
    [{ part: 'fields' }, { section: 'fields' }],
    [{ part: 'types' }, { section: 'types' }],
    [{ part: 'blocked_states' }, { section: 'states', column: 'blocked' }],
    [{ part: 'dependency_types' }, { section: 'types', column: 'external' }],
    [field('activated_date'), { section: 'fields', field: 'activated_date' }],
  ])('%j', (target, expected) => {
    expect(reviewTarget(note('warning', 'm', [target, { part: 'types' }]))).toEqual(expected);
  });

  it('gives none when the note names no part of the profile', () => {
    expect(reviewTarget(note('warning', 'The project could not be read (timeout).'))).toBeNull();
    const old = { severity: 'warning', kind: 'warning', message: 'm' } as unknown as DetectionNote;
    expect(reviewTarget(old)).toBeNull();
  });
});

describe('summaryLine', () => {
  it('says what was detected in plain words', () => {
    const p = profile(
      { hidden_types: ['B'], links: { parent: 'p', dependencies: [{ forward: 'f', reverse: 'r' }] } },
      { points: 'x' },
    );
    expect(summaryLine(p)).toBe(
      'Detected from the server: 1 level, 1 type shown of 2, a points field, 1 dependency link type.',
    );
    expect(summaryLine(p, 'Agile')).toBe(
      'Detected from the server, closest to Agile: 1 level, 1 type shown of 2, a points field, 1 dependency link type.',
    );
  });
});
