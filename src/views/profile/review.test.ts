import { describe, expect, it } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/process-diff.json';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { ProcessShape } from '../../api/generated/ProcessShape';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { StateCategory } from '../../api/generated/StateCategory';
import type { UnknownUse } from '../../api/generated/UnknownUse';
import type { WorkItem } from '../../api/generated/WorkItem';
import { DEFAULT_SETTINGS, projectEntry } from '../../domain/settings';
import { processQuestions, type CheckedProcess, type Questions } from './processQuestions';
import { affected, barText, shownQuestions } from './review';

const { base } = shared;
const shape = base.shape as unknown as ProcessShape;
const mine = {
  ...base.profile,
  id: 'p',
  fields: { ...base.profile.fields, changed_date: 'System.ChangedDate' },
  starting_point: { ...shape, fields: { ...shape.fields, changed_date: 'System.ChangedDate' } },
} as unknown as Profile;

const item = (id: number, item_type: string, state: string, over: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: `Item ${id}`,
  item_type,
  state,
  state_category: 'proposed',
  parent: null,
  iteration: 'Atlas\\Sprint 1',
  tags: [],
  points: null,
  priority: null,
  assignee: null,
  url: '',
  blocked_reason: null,
  blocked_flag: false,
  external_owner: null,
  changed: '2026-11-01T08:00:00Z',
  state_changed: null,
  activated: null,
  closed: null,
  target: null,
  rank: null,
  teams: [],
  ...over,
});

const sprint = { name: 'Sprint 1', path: 'Atlas\\Sprint 1', start: '2026-12-21', finish: '2027-01-04' };

function snapOf(items: WorkItem[], unknown?: UnknownUse, over: Partial<AppSnapshot> = {}): AppSnapshot {
  const project = { ...projectEntry('a', 'Atlas'), process_template_id: 't1' };
  const data = { items, dependencies: [], iterations: [sprint], warnings: [], calendar: null, teams: [], unknown };
  return {
    settings: { ...DEFAULT_SETTINGS, projects: [project], active_project: 'a', process_defaults: { t1: 'p' } },
    has_token: true,
    profile: mine,
    profile_source: 'process_default',
    profile_role: 'process',
    profiles: [{ id: 'p', name: 'P', process_template_id: 't1', projects: ['a'], current: { profile: mine } }],
    data: data as unknown as Snapshot,
    fetched_at: Date.UTC(2026, 11, 29) / 1000,
    warnings: [],
    ...over,
  };
}

function askedOf(snap: AppSnapshot, changes: Partial<ProcessShape> = {}, hidden: string[] = []): Questions {
  const now = { ...mine.starting_point!, ...changes };
  const levels = now.levels ?? mine.levels;
  const found = { profile: { ...mine, levels, starting_point: now }, server_fields: [], team_hidden_types: hidden };
  const asked = processQuestions(snap, found as CheckedProcess);
  if (!asked) throw new Error('nobody is asked');
  return asked;
}

const withState = (name: string, category: StateCategory): Partial<ProcessShape> => ({
  types: shape.types.map((t) => (t.name === 'Story' ? { ...t, states: [...t.states, { name, category }] } : t)),
});

describe('what the bar says', () => {
  const effects = (category: StateCategory, changed: string) => {
    const snap = snapOf([item(1, 'Story', 'In Test', { changed }), item(2, 'Story', 'New', { changed })]);
    const asked = askedOf(snap, withState('In Test', category));
    expect(asked.list).toHaveLength(1);
    return affected(snap, asked);
  };

  it('names only what looks different after a yes', () => {
    // An old item in progress is stale. The same state does not change what is done.
    expect(effects('in_progress', '2026-11-01T08:00:00Z')).toEqual(['Sprint', 'Stale']);
    expect(effects('in_progress', '2026-12-28T08:00:00Z')).toEqual(['Sprint']);
    expect(effects('completed', '2026-12-28T08:00:00Z')).toEqual(['Sprint', 'Done so far']);
    // It counts as not started already.
    expect(effects('proposed', '2026-11-01T08:00:00Z')).toEqual([]);
  });

  it('says nothing about a type whose items are not loaded', () => {
    const snap = snapOf([item(1, 'Story', 'New')]);
    const types = [...shape.types, { name: 'Research', states: [{ name: 'Open', category: 'proposed' as const }] }];
    const levels = shape.levels!.map((l) =>
      l.types.includes('Story') ? { ...l, types: [...l.types, 'Research'] } : l,
    );
    const asked = askedOf(snap, { types, levels });
    expect(asked.list).toHaveLength(1);
    expect(affected(snap, asked)).toEqual([]);
    expect(barText(asked, [])).toBe('1 change needs your review.');
  });

  it('names the views that draw links', () => {
    const link = { forward: 'Needs', reverse: 'Needed by' };
    const snap = snapOf([item(1, 'Story', 'New')], { links: [{ link, items: 7, reviewed: false }], states: [] });
    const asked = askedOf(snap);
    expect(barText(asked, affected(snap, asked))).toBe('1 change needs your review. It affects Waves and Roadmap.');
    const more = { ...asked, list: [...asked.list, ...asked.list, ...asked.list] };
    expect(barText(more, ['Sprint', 'Stale', 'Waves'])).toBe(
      '3 changes need your review. They affect Sprint, Stale, and Waves.',
    );
  });
});

it('asks a project that moved with its own profile about that first, and only when there is a choice', () => {
  const own = { ...mine, process_template_id: 't0' };
  const profiles = (ids: string[]) =>
    ids.map((id) => ({ id, name: id, process_template_id: 't1', projects: id === 'own' ? ['a'] : [], current: { profile: own } })); // prettier-ignore
  const project = { ...projectEntry('a', 'Atlas'), process_template_id: 't1', profile_id: 'own' };
  const settings = { ...DEFAULT_SETTINGS, projects: [project], active_project: 'a', process_defaults: { t1: 'p' } };
  const at = (ids: string[]) =>
    snapOf([item(1, 'Story', 'In Test')], undefined, {
      settings,
      profile: { ...own, id: 'own' },
      profile_role: 'own',
      profiles: profiles(ids),
    });
  const kinds = (ids: string[], changes: Partial<ProcessShape>) => {
    const snap = at(ids);
    return shownQuestions(snap, askedOf(snap, changes))?.list.map((q) => q.kind);
  };
  const test = withState('In Test', 'in_progress');
  expect(kinds(['own', 'p'], test)).toEqual(['process']);
  expect(kinds(['own'], test)).toEqual(['line']);
  expect(kinds(['own'], {})).toBeUndefined();
});
