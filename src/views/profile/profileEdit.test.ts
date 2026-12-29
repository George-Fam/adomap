import { describe, expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import {
  addServerStates,
  isDeclined,
  needsAreaPathField,
  parseProfile,
  presetAreaPathField,
  renameLevel,
  setField,
} from './profileEdit';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type P = Record<string, any>;
const valid = (): P => ({
  format: 1,
  name: 'T',
  origin: { kind: 'preset' },
  levels: [{ name: 'L', types: ['A'] }],
  types: [{ name: 'A', color: '', states: [{ name: 'S', category: 'proposed', color: '' }] }],
  hidden_types: [],
  hidden_states: [],
  links: { parent: 'p', dependencies: [{ forward: 'f', reverse: 'r' }] },
  fields: { id: 'a', project: 'b', title: 'c', item_type: 'd', state: 'e', iteration: 'f', tags: 'g', assignee: 'h' },
  wiql_filter: '',
});

describe('parseProfile validation', () => {
  it('accepts a valid profile', () => {
    const { profile, wiqlFilter } = parseProfile(JSON.stringify({ ...valid(), wiql_filter: '[x] = 1' }));
    expect([profile.origin.kind, profile.format, wiqlFilter]).toEqual(['edited', 2, '[x] = 1']);
    expect(profile).not.toHaveProperty('wiql_filter');
  });
  it('keeps the starting point and the level ids of an exported profile', () => {
    const levels = [{ name: 'L', types: ['A'], id: 'Ex.L' }];
    const starting_point = { types: [{ name: 'A', states: [] }], levels };
    const { profile } = parseProfile(JSON.stringify({ ...valid(), format: 2, levels, starting_point }));
    expect(profile).toMatchObject({ levels, starting_point });
    expect(setField(renameLevel(profile, 0, 'Mine'), 'points', 'P')).toMatchObject({
      levels: [{ ...levels[0], name: 'Mine' }],
      starting_point,
    });
  });
  it.each([
    ['format', (o: P) => (o.format = 3)],
    ['links.parent', (o: P) => delete o.links.parent],
    ['links.dependencies[0].reverse', (o: P) => (o.links.dependencies[0].reverse = 1)],
    ['fields.tags', (o: P) => delete o.fields.tags],
    ['levels[0].types', (o: P) => (o.levels[0].types = [1])],
    ['types[0].states[0].category', (o: P) => (o.types[0].states[0].category = 'done')],
  ])('names the bad path %s', (path, mut) => {
    const o = valid();
    mut(o);
    expect(() => parseProfile(JSON.stringify(o))).toThrow(path);
  });
});

describe('area path field', () => {
  const { profile } = parseProfile(JSON.stringify(valid()));
  const withField = (area_path: string | null, origin: Profile['origin'] = { kind: 'edited' }): Profile => ({
    ...profile,
    origin,
    fields: { ...profile.fields, area_path },
  });

  it('is needed only with an area path and no field', () => {
    expect(needsAreaPathField(withField(null), 'Atlas\\Team')).toBe(true);
    expect(needsAreaPathField(withField(null), ' ')).toBe(false);
    expect(needsAreaPathField(withField('F.Area'), 'Atlas')).toBe(false);
  });
  it('comes from the preset the profile came from, else from the first preset naming one', () => {
    const presets = [
      withField(null, { kind: 'preset', id: 'p0' }),
      withField('F.First', { kind: 'preset', id: 'p1' }),
      withField('F.Own', { kind: 'preset', id: 'p2' }),
    ];
    expect(presetAreaPathField(withField(null, { kind: 'preset', id: 'p2' }), presets)).toBe('F.Own');
    expect(presetAreaPathField(withField(null), presets)).toBe('F.First');
    expect(presetAreaPathField(withField(null), presets.slice(0, 1))).toBeNull();
  });
});

describe('declined fields', () => {
  const { profile } = parseProfile(JSON.stringify(valid()));

  it('lists a field emptied on purpose once, and drops it when a field is chosen again', () => {
    const named = setField(profile, 'activated_date', 'F.Started');
    expect(named.declined_fields).toEqual([]);
    const emptied = setField(setField(named, 'activated_date', ' '), 'activated_date', '');
    expect(emptied.fields.activated_date).toBeNull();
    expect(emptied.declined_fields).toEqual(['activated_date']);
    expect(isDeclined(emptied, 'activated_date')).toBe(true);
    const chosen = setField(emptied, 'activated_date', 'F.Started');
    expect(chosen.declined_fields).toEqual([]);
    expect(isDeclined(chosen, 'activated_date')).toBe(false);
  });
  it('reads an imported list without repeats or chosen fields, keeping unknown keys', () => {
    const o = valid();
    o.fields.closed_date = 'F.Closed';
    o.declined_fields = ['activated_date', 'no_such_field', 'activated_date', 'closed_date'];
    expect(parseProfile(JSON.stringify(o)).profile.declined_fields).toEqual(['activated_date', 'no_such_field']);
    expect(profile.declined_fields).toEqual([]);
  });
});

describe('addServerStates', () => {
  const profile = (types: Array<[string, Array<[string, string]>]>): Profile =>
    ({
      ...valid(),
      types: types.map(([name, states]) => ({
        name,
        color: '',
        states: states.map(([n, category]) => ({ name: n, category, color: '' })),
      })),
    }) as unknown as Profile;

  it('adds the states and types the preset lacks, with the server categories, and keeps the preset', () => {
    const preset = profile([
      [
        'Story',
        [
          ['New', 'proposed'],
          ['Closed', 'completed'],
        ],
      ],
    ]);
    const detected = profile([
      [
        'Story',
        [
          ['New', 'proposed'],
          ['Closed', 'removed'],
          ['Completed', 'completed'],
        ],
      ],
      ['Spike', [['Completed', 'completed']]],
    ]);
    const out = addServerStates(preset, detected);
    expect(out.types.map((t) => [t.name, t.states.map((s) => `${s.name}:${s.category}`)])).toEqual([
      ['Story', ['New:proposed', 'Closed:completed', 'Completed:completed']],
      ['Spike', ['Completed:completed']],
    ]);
  });
});
