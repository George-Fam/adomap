import { expect, it } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/process-diff.json';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import { DEFAULT_SETTINGS, projectEntry } from '../../domain/settings';
import { copyFor, setUpQuestion, setUpState, withAnswer } from './setUp';

const base = shared.base.profile as unknown as Profile;
const profile = (id: string): Profile => ({ ...base, id, name: id });
const uses = (id: string, projects: string[]) => ({
  id,
  name: id,
  process_template_id: 't1',
  projects,
  current: { profile: profile(id) },
});

// Harbor is new. Atlas and Beacon follow the process, Delta has its own profile, and Cedar and Echo share one.
function world(over: Partial<AppSnapshot> = {}, asked: object = { ask_profile: true }): AppSnapshot {
  return {
    settings: {
      ...DEFAULT_SETTINGS,
      projects: [{ ...projectEntry('h', 'Harbor', { process_template_id: 't1' }), ...asked }],
      active_project: 'h',
      process_defaults: { t1: 'agile' },
    },
    has_token: true,
    profile: profile('agile'),
    profile_source: 'process_default',
    profile_role: 'process',
    process_projects: ['a', 'b', 'h'],
    process_exceptions: ['e', 'd', 'c', 'x'],
    project_names: { a: 'Atlas', b: 'Beacon', c: 'Cedar', d: 'Delta', e: 'Echo', h: 'Harbor' },
    process_name: 'Agile Team',
    profiles: [uses('agile', ['a', 'b', 'h']), uses('delta', ['d']), uses('group', ['c', 'e']), uses('old', ['x'])],
    data: null,
    fetched_at: null,
    warnings: [],
    ...over,
  };
}

it('asks about a new project once, and only with something to copy', () => {
  const q = setUpQuestion(world());
  expect(q?.sharedWith).toBe('Atlas and Beacon');
  // By name: a project whose name is not known is left out.
  expect(q?.sources.map((s) => [s.name, s.profile.id])).toEqual([
    ['Cedar', 'group'],
    ['Delta', 'delta'],
    ['Echo', 'group'],
  ]);
  // Projects from before the question have no mark.
  expect(setUpQuestion(world({}, {}))).toBeNull();
  expect(setUpQuestion(world({ process_exceptions: [] }))).toBeNull();
  for (const profile_role of ['own', 'shared', 'fallback'] as const)
    expect(setUpQuestion(world({ profile_role }))).toBeNull();
  expect(setUpQuestion(world({ profile: null }))).toBeNull();
  const answered = withAnswer(world().settings!, 'h');
  expect(answered.projects[0]).not.toHaveProperty('ask_profile');
  expect(setUpQuestion(world({ settings: answered }))).toBeNull();
});

it('names a copy after the process and its new project', () => {
  const q = setUpQuestion(world())!;
  expect(copyFor(q, q.sources[1]!)).toEqual({ ...profile('delta'), name: 'agile (Harbor)' });
});

it('tells an answer by someone else from a question that no longer applies', () => {
  const q = setUpQuestion(world())!;
  expect(setUpState(world(), q)).toBe('open');
  // Nobody has answered: the profile to copy is still on the page.
  expect(setUpState(world({ process_exceptions: [] }), q)).toBe('open');
  expect(setUpState(world({}, {}), q)).toBe('answered');
  expect(setUpState(world({ profile_role: 'own' }), q)).toBe('answered');
  expect(setUpState(world({ profile_role: 'fallback' }), q)).toBe('gone');
  expect(setUpState(world({ profile: null }), q)).toBe('gone');
  expect(setUpState(world(), { ...q, projectId: 'other' })).toBe('gone');
  expect(setUpState(world({}, {}), { ...q, processId: 'before the move' })).toBe('gone');
});
