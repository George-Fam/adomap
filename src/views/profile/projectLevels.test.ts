import { expect, it } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/hidden-levels.json';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import { hideInProject } from '../../domain/projectView';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY, projectEntry } from '../../domain/settings';
import { hidesEverything, lastShown, leftWithoutLevels, levelView, newlyHidden } from './projectLevels';

const base = { levels: shared.levels, types: shared.types, hidden_types: [] as string[] } as unknown as Profile;
const hides = (...types: string[]): ProjectOverlay => ({ ...EMPTY_OVERLAY, hidden_types: types });
const views = (o: ProjectOverlay, p = base) => p.levels.map((l) => levelView(l, p, o));

it('tells what the project hides from what the profile hides', () => {
  expect(views(hides())).toEqual(['shown', 'shown', 'shown']);
  expect(views(hides('Story', 'Bug'))).toEqual(['shown', 'hidden', 'shown']);
  expect(views(hides('Bug'))).toEqual(['shown', 'some', 'shown']);
  const p = { ...base, hidden_types: ['Task', 'Bug'] };
  expect(views(hides(), p)).toEqual(['shown', 'shown', 'profile']);
  expect(views(hides('Story', 'Task'), p)).toEqual(['shown', 'hidden', 'hidden']);
});

it('shows and draws the same levels', () => {
  for (const c of shared.cases) {
    const p = { ...base, hidden_types: c.profile };
    const seen = p.levels.filter((l) => ['shown', 'some'].includes(levelView(l, p, hides(...c.project))));
    expect(
      seen.map((l) => l.name),
      c.name,
    ).toEqual(c.levels);
  }
});

it('leaves the project at least one level', () => {
  expect(lastShown(base, hides('Epic'))).toBeNull();
  expect(lastShown(base, hides('Epic', 'Task'))?.name).toBe('Stories');
  const p = { ...base, hidden_types: ['Task'] };
  expect(lastShown(p, hides('Epic'))?.name).toBe('Stories');
  expect(newlyHidden(p, hides('Epic'), ['Epic', 'Task'])).toEqual(['Task']);
  // The team shows only a level that the profile hides.
  expect(newlyHidden(p, hides(), ['Epic', 'Story', 'Bug'])).toEqual([]);
  const once = hideInProject(hides('Epic'), ['Story', 'Bug'], true);
  expect(hideInProject(once, ['Story', 'Bug'], false)).toEqual(hides('Epic'));
});

const snap = (over: Partial<AppSnapshot> = {}, saved = hides()): AppSnapshot => ({
  settings: {
    ...DEFAULT_SETTINGS,
    projects: [{ ...projectEntry('a', 'A'), overlay: saved }],
    active_project: 'a',
  },
  has_token: true,
  profile: base,
  profile_source: null,
  profile_role: 'process',
  process_projects: ['a'],
  profiles: [],
  data: null,
  fetched_at: null,
  warnings: [],
  ...over,
});

it('names the other projects that a save leaves without a level', () => {
  const projects = ['a', 'b', 'c', 'd'];
  const current = { profile: base };
  const at = snap({
    process_projects: projects,
    profiles: [{ id: 'p', name: 'P', process_template_id: 't1', projects, current }],
    // Nothing changes for d: it shows no level already.
    project_hidden_types: { a: ['Epic'], b: ['Epic'], c: ['Task'], d: ['Epic', 'Story', 'Bug', 'Task'] },
  });
  const next = { ...base, hidden_types: ['Story', 'Bug', 'Task'] };
  expect(leftWithoutLevels(at, next, 'process')).toEqual(['b']);
  expect(leftWithoutLevels(at, next, 'shared')).toEqual(['b']);
  expect(leftWithoutLevels(at, next, 'project')).toEqual([]);
  expect(leftWithoutLevels(at, base, 'process')).toEqual([]);
});

it('finds every save that leaves the project without a level', () => {
  const save = (profile: Profile | null, overlay: ProjectOverlay | null, scope: 'project' | 'process' = 'project') => ({
    first: null,
    profile,
    overlay,
    scope,
  });
  const hidden = { ...base, hidden_types: ['Story', 'Bug', 'Task'] };
  const taken = { ...base, levels: base.levels.map((l) => ({ ...l, types: l.name === 'Epics' ? l.types : [] })) };
  for (const p of [hidden, taken]) {
    expect(hidesEverything(snap(), save(p, hides('Epic')))).toBe(true);
    // The settings are saved already, and the profile reaches the project.
    expect(hidesEverything(snap({}, hides('Epic')), save(p, null, 'process'))).toBe(true);
    expect(hidesEverything(snap(), save(p, null))).toBe(false);
  }
  // Its own profile has only Stories, whatever the one of the process has.
  const own = { ...base, levels: base.levels.filter((l) => l.name === 'Stories') };
  const owner = { profile: own, profile_role: 'own' as const, process_projects: ['b'] };
  expect(hidesEverything(snap(owner), save(null, hides('Story', 'Bug')))).toBe(true);
  expect(hidesEverything(snap(owner, hides('Epic')), save(hidden, null, 'process'))).toBe(false);
  // Others can hide the rest in the profile of the process. Other changes can still be saved then.
  expect(hidesEverything(snap({ profile: hidden }, hides('Epic')), save(null, { ...hides('Epic'), area_path: 'x' }))).toBe(false); // prettier-ignore
  expect(hidesEverything(snap({ profile: null }), save({ ...base, levels: [] }, null, 'process'))).toBe(false);
});
