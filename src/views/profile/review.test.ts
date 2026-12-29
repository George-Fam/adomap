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
import { affected, barText, heard, say, shownQuestions, unsay, type Said } from './review';
import { questionText, reachText, refusedText, reviewAnswersText } from './reviewText';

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

describe('the review', () => {
  const textOf = (snap: AppSnapshot, asked: Questions) => asked.list.map((q) => questionText(q, asked, snap));

  const line = (key: string, needs: string[] = [], process = '') => ({
    key,
    needs,
    group: 'new',
    differences: [{ key, name: key, process }],
    brings: [],
  });
  const askedLines = (lines: Array<ReturnType<typeof line>>, scope = 'process') => {
    const list = lines.map((l) => ({ kind: 'line', key: l.key, items: 0, line: l }));
    return { scope, review: { lines }, list, more: false } as unknown as Questions;
  };
  const answers = (asked: Questions, said: readonly Said[]) => Object.fromEntries(heard(asked, said));

  it('answers the lines that belong together at once, and takes back what only followed', () => {
    const asked = askedLines([line('level'), line('type', ['level']), line('other')]);
    const yes = say(asked, [], 'type', true);
    expect(answers(asked, yes)).toEqual({ type: true, level: true });
    const no = say(asked, yes, 'level', false);
    expect(answers(asked, no)).toEqual({ type: false, level: false });
    // The no to the type only followed from the no to its level.
    expect(answers(askedLines([line('type'), line('other')]), say(asked, [], 'level', false))).toEqual({});
    expect(answers(asked, say(asked, no, 'level', true))).toEqual({ type: true, level: true });
    expect(answers(asked, unsay(asked, yes, 'level'))).toEqual({});
    expect(answers(asked, unsay(asked, say(asked, yes, 'other', true), 'type'))).toEqual({ other: true });
  });

  it('drops an answer when the question says something else', () => {
    const asked = askedLines([line('state', [], 'in_progress'), line('other')]);
    const said = say(asked, say(asked, [], 'state', true), 'other', false);
    expect(answers(askedLines([line('state', [], 'in_progress'), line('other')]), said)).toEqual({ state: true, other: false }); // prettier-ignore
    expect(answers(askedLines([line('state', [], 'completed'), line('other')]), said)).toEqual({ other: false });
    expect(answers(askedLines([line('state', [], 'in_progress')], 'project'), said)).toEqual({});
  });

  it('says what an answer changes, and for whom', () => {
    const loaded = [item(1, 'Story', 'In Test'), item(2, 'Story', 'In Test')];
    const over = { process_projects: ['a', 'b'], project_names: { b: 'Beacon' }, process_name: 'Agile Team' };
    const hintOf = (items: WorkItem[], category: StateCategory) => {
      const snap = snapOf(items, undefined, over);
      return textOf(snap, askedOf(snap, withState('In Test', category)))[0];
    };
    expect(hintOf(loaded, 'in_progress')).toEqual({
      question: 'Use the new state In Test?',
      hint: '2 loaded items in In Test will count as in progress. Right now they count as not started. Used by Story.',
    });
    expect(hintOf(loaded.slice(1), 'proposed')?.hint).toBe(
      '1 loaded item in In Test will still count as not started. Used by Story.',
    );
    expect(hintOf([item(1, 'Story', 'New')], 'completed')?.hint).toBe(
      'It will count as completed. No loaded items are in it yet. Used by Story.',
    );
    const snap = snapOf(loaded, undefined, over);
    const asked = askedOf(snap, withState('In Test', 'completed'));
    // The name of the open project is in the settings too.
    expect(reachText(snap, asked)).toEqual({
      question: 'Applies to 2 projects on Agile Team',
      hint: 'Atlas and Beacon',
    });
    expect(reachText({ ...snap, process_projects: [] }, asked).question).toBe('Applies to 1 project on Agile Team');
  });

  it('names a link type as Azure DevOps does', () => {
    const link = { forward: 'Ex.Dep-Forward', reverse: 'Ex.Dep-Reverse' };
    const snap = snapOf([item(1, 'Story', 'New')], { links: [{ link, items: 1, reviewed: false }], states: [] });
    const asked = askedOf(snap);
    const linkNames = { 'Ex.Dep-Forward': 'Successor', 'Ex.Dep-Reverse': 'Predecessor' };
    expect(textOf(snap, { ...asked, review: { ...asked.review, linkNames } })).toEqual([
      {
        question: 'Count Successor / Predecessor links as dependencies?',
        hint: '1 loaded item uses this link type. Right now Waves and Roadmap do not show these links.',
      },
    ]);
    expect(textOf(snap, asked)[0]?.question).toContain('Ex.Dep-Forward / Ex.Dep-Reverse');
  });

  it('says that a field is in use already only when it is', () => {
    const plain = snapOf([item(1, 'Story', 'New')]);
    const fields = { ...mine.starting_point!.fields, target_date: 'Ex.Target' };
    const visit = { ...plain, profile: { ...mine, fields: { ...mine.fields, target_date: 'Ex.Target' } } };
    const hint = (snap: AppSnapshot) => textOf(snap, askedOf(snap, { fields }))[0]?.hint;
    expect(hint(plain)).toBe('Field Ex.Target. Right now adomap does not use it.');
    expect(hint(visit)).toContain('Used for this visit only');
  });

  it('tells a version by someone else from another failure', () => {
    const before = snapOf([]);
    const profiles = [
      { ...before.profiles[0]!, current: { profile: mine, saved_by: 'Casey Placeholder', saved_at: 9 } },
    ];
    const after = { ...before, profiles };
    const error = { code: 'storage' as const, message: 'No answer.' };
    const told = { before, after, error, open: true };
    expect(refusedText(told)).toBe(
      'Casey Placeholder saved changes while you were reviewing, so your answers were not saved. Save again to add yours without overwriting theirs.',
    );
    expect(refusedText({ ...told, after: before })).toBe('No answer.');
    // The first of two saves worked.
    expect(refusedText({ ...told, after: before, project: 'Atlas' })).toBe('Your answers for Atlas were not saved. No answer.'); // prettier-ignore
    // Without the data, nobody knows whether questions are left.
    expect(refusedText({ ...told, after: before, open: null })).toBe('No answer.');
    expect(refusedText({ ...told, open: false })).toContain('were not saved. There is nothing left to answer.');
    expect(reviewAnswersText(1, true, false)).toBe('Your answer from the review will be saved first for all projects.');
    expect(reviewAnswersText(2, false, true)).toBe('Your answers from the review were saved.');
  });
});
