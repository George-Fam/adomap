import { describe, expect, it } from 'vitest';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Profile } from '../api/generated/Profile';
import type { ProfileSource } from '../api/generated/ProfileSource';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY, profileNotice } from './settings';

const project = (id: string, template: string) => ({
  id,
  name: id.toUpperCase(),
  team: '',
  profile_id: null,
  process_template_id: template,
  overlay: EMPTY_OVERLAY,
});

/** Projects `a` and `b` on process `t1`, `c` on `t2`, all using profile `p`; `active` shown. */
const snap = (active: string, source: ProfileSource, users: string[]): AppSnapshot => ({
  settings: {
    ...DEFAULT_SETTINGS,
    projects: [project('a', 't1'), project('b', 't1'), project('c', 't2')],
    active_project: active,
  },
  has_token: true,
  profile: { id: 'p', name: 'Agile' } as Profile,
  profile_source: source,
  profiles: [{ id: 'p', name: 'Agile', process_template_id: 't1', projects: users }],
  data: null,
  fetched_at: null,
  warnings: [],
});

describe('profileNotice', () => {
  it('counts the other projects sharing the profile', () => {
    expect(profileNotice(snap('b', 'process_default', ['a', 'b']))?.text).toBe(
      'Uses profile "Agile", shared with 1 other project.',
    );
    expect(profileNotice(snap('a', 'pinned', ['a']))?.text).toBe('Uses profile "Agile".');
  });

  it('offers a choice when the process has no profile', () => {
    expect(profileNotice(snap('c', 'collection_default', ['a', 'b', 'c']))).toEqual({
      kind: 'unknown_process',
      text: 'No profile for the process of C yet. It uses the collection default, "Agile".',
      templateId: 't2',
      profileId: 'p',
    });
  });

  it('says nothing without a resolved profile (the web extension)', () => {
    expect(profileNotice({ ...snap('a', 'pinned', ['a']), profile_source: null })).toBeNull();
  });
});
