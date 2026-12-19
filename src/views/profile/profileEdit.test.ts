import { describe, expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import { needsAreaPathField, parseProfile, presetAreaPathField } from './profileEdit';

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
