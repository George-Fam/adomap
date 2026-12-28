import { describe, expect, it, vi } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { profile as baseProfile } from '../testing';
import { shownSprint } from '../../domain/currentSprint';
import { heldUp, sprintSummary, widgetView } from './model';

vi.stubEnv('TZ', 'UTC');

// Synthetic names ensure the model reads types, states, and fields from the profile.
const profile: Profile = {
  ...baseProfile(),
  levels: [
    { name: 'Goals', types: ['Goal'] },
    { name: 'Tasks', types: ['Task', 'Wait'] },
  ],
  fields: { ...baseProfile().fields, points: 'Custom.Size' },
  blocked_states: ['Stuck'],
  dependency_types: ['Wait'],
};

const mk = (id: number, o: Partial<WorkItem>): WorkItem =>
  workItem(id, { item_type: 'Task', state: 'Doing', state_category: 'in_progress', ...o });

const snapshot = (items: WorkItem[]): Snapshot => ({
  items,
  dependencies: [],
  warnings: [],
  calendar: null,
  teams: [],
  outside_dependencies: [],
  default_team: null,
  forecast_teams: [],
  iterations: [
    { path: 'P\\S1', name: 'S1', start: '2026-03-02T00:00:00Z', finish: '2026-03-13T00:00:00Z' },
    { path: 'P\\S2', name: 'S2', start: '2026-03-16T00:00:00Z', finish: '2026-03-27T00:00:00Z' },
  ],
});

const FETCHED = Date.parse('2026-03-18T12:00:00Z') / 1000;

describe('widget model', () => {
  it("takes the running sprint and sums its cards' points by status", () => {
    const items = [
      mk(1, { item_type: 'Goal', iteration: 'P\\S2' }),
      mk(2, { parent: 1, iteration: 'P\\S2', points: 3 }),
      mk(3, { parent: 1, iteration: 'P\\S2', points: 5, state: 'Stuck' }),
      mk(4, { parent: 1, iteration: 'P\\S2', points: 2, state: 'Done', state_category: 'completed' }),
      mk(5, { parent: 1, iteration: 'P\\S1', points: 8 }),
    ];
    const view = widgetView(snapshot(items), profile, FETCHED, true);
    expect(view.usePoints).toBe(true);
    expect(shownSprint(view.ctx)).toBe(1);
    const s = sprintSummary(view);
    expect(s?.sprint).toBe(1);
    expect([s?.summary.inProgress.points, s?.summary.blocked.points, s?.summary.done.points]).toEqual([3, 5, 2]);
  });

  it('counts on the level that carries the points when the card level has none', () => {
    const p: Profile = {
      ...profile,
      levels: [
        { name: 'Goals', types: ['Goal'] },
        { name: 'Tasks', types: ['Task'] },
        { name: 'Steps', types: ['Step'] },
      ],
    };
    const items = [
      mk(1, { item_type: 'Goal' }),
      mk(2, { parent: 1, iteration: 'P\\S2' }),
      mk(3, { parent: 2, item_type: 'Step', iteration: 'P\\S2', points: 4 }),
    ];
    const view = widgetView(snapshot(items), p, FETCHED, true);
    expect(view.ctx.model.cardLevel).toBe(2);
    expect(sprintSummary(view)?.summary.inProgress.points).toBe(4);
  });

  it('has no sprint without iterations', () => {
    const view = widgetView({ ...snapshot([mk(1, {})]), iterations: [] }, profile, FETCHED, true);
    expect(sprintSummary(view)).toBeNull();
  });

  it('counts blocked items and open dependencies, and names the one holding up the most', () => {
    const items = [
      mk(1, { item_type: 'Goal' }),
      mk(2, { parent: 1, state: 'Stuck', state_changed: '2026-03-01T00:00:00Z' }),
      mk(3, { parent: 1, item_type: 'Wait', state_changed: '2026-03-17T00:00:00Z' }),
      mk(4, { parent: 1 }),
      mk(5, { parent: 1 }),
      mk(6, { parent: 1, item_type: 'Wait', state: 'Done', state_category: 'completed' }),
      mk(7, { item_type: 'Goal' }),
      mk(8, { parent: 7, state: 'Stuck', state_changed: '2026-02-01T00:00:00Z' }),
    ];
    const linked = { ...snapshot(items), dependencies: [{ predecessor: 3, successor: 4 }] };
    const m = heldUp(widgetView(linked, profile, FETCHED, true).ctx);
    expect([m.hasBlocked, m.hasDeps, m.blocked, m.deps]).toEqual([true, true, 2, 1]);
    expect([m.worst?.item.id, m.worst?.kind, m.worst?.waiting]).toEqual([3, 'dependency', 1]);
  });

  it('counts the held up items of every team for the whole project, and only its own with a team chosen', () => {
    const teams = ['Red', 'Blue'];
    const items = teams.map((team, i) => mk(i + 1, { iteration: 'P\\S2', points: 1, state: 'Stuck', teams: [team] }));
    const two = { ...snapshot(items), teams: teams.map((team) => ({ project: 'P', team, iterations: [] })) };
    const blocked = (wholeProject: boolean): number =>
      heldUp(widgetView(two, profile, FETCHED, wholeProject).ctx).blocked;
    expect([blocked(true), blocked(false)]).toEqual([2, 1]);
  });

  it('ranks equal holds by age, and says when the profile names neither', () => {
    const items = [
      mk(2, { state: 'Stuck', state_changed: '2026-03-10T00:00:00Z' }),
      mk(8, { state: 'Stuck', state_changed: '2026-02-01T00:00:00Z' }),
    ];
    expect(heldUp(widgetView(snapshot(items), profile, FETCHED, true).ctx).worst?.item.id).toBe(8);
    const none = heldUp(
      widgetView(snapshot(items), { ...profile, blocked_states: [], dependency_types: [] }, FETCHED, true).ctx,
    );
    expect([none.hasBlocked, none.hasDeps, none.blocked, none.deps, none.worst]).toEqual([false, false, 0, 0, null]);
  });
});
