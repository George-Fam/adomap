import { describe, expect, it } from 'vitest';
import shared from '../../crates/adomap-core/testdata/hidden-levels.json';
import type { Profile } from '../api/generated/Profile';
import { isLinkOnly } from './linkItems';
import { visibleLevels } from './mapModel';
import { hideInProject, shownProfile } from './projectView';
import { EMPTY_OVERLAY } from './settings';

const profileOf = (hidden_types: string[]) =>
  ({
    levels: shared.levels,
    types: shared.types,
    dependency_types: shared.dependency_types,
    hidden_types,
    hidden_states: [],
  }) as unknown as Profile;

describe('what a project shows', () => {
  it.each(shared.cases)('$name', (c) => {
    const p = shownProfile(profileOf(c.profile), { ...EMPTY_OVERLAY, hidden_types: c.project });
    expect(visibleLevels(p).map((i) => p.levels[i]?.name)).toEqual(c.levels);
    const linkOnly = isLinkOnly(p);
    const [forLinks, shown] = [true, false].map((on) =>
      p.types.map((t) => t.name).filter((item_type) => linkOnly({ item_type }) === on),
    );
    expect({ shown, forLinks }).toEqual({ shown: c.shown, forLinks: c.links_only });
  });

  it('hides a level in one project and shows it again, without a change of the profile', () => {
    const profile = profileOf(['Task']);
    const before = structuredClone(profile);
    const hidden = hideInProject({ ...EMPTY_OVERLAY, area_path: 'Atlas' }, ['Epic'], true);
    expect(hidden).toEqual({ ...EMPTY_OVERLAY, area_path: 'Atlas', hidden_types: ['Epic'] });
    expect(hideInProject(hidden, ['Epic'], true)).toEqual(hidden);
    expect(visibleLevels(shownProfile(profile, hidden))).toEqual([1]);
    // Another project on the same profile.
    expect(shownProfile(profile, EMPTY_OVERLAY)).toBe(profile);
    expect(profile).toEqual(before);
    expect(hideInProject(hidden, ['Epic'], false).hidden_types).toEqual([]);
  });
});
