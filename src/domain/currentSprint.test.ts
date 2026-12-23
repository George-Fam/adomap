import { expect, it, vi } from 'vitest';
import { workItem } from '../testing/workItem';
import { currentPaths, shownSprint, teamSprints, type SprintSource } from './currentSprint';
import type { MapColumn, MapModel } from './mapModel';

vi.stubEnv('TZ', 'UTC');

const sprint = (name: string, start: string | null, finish: string | null): MapColumn & { path: string } => ({
  path: `P\\${name}`,
  name,
  start: start && `2026-${start}T00:00:00Z`,
  finish: finish && `2026-${finish}T00:00:00Z`,
});
const S1 = sprint('S1', '05-01', '05-14');
const S2 = sprint('S2', '05-15', '05-28');
const S3 = sprint('S3', '06-01', '06-14');
const source = (columns: MapColumn[], day: string, forecastTeams?: SprintSource['forecastTeams']): SprintSource => ({
  model: { columns, groups: [] as MapModel['groups'] },
  asOf: `2026-${day}T00:00:00Z`,
  forecastTeams,
});

it('shows the current sprint, else the last one started, else the first with open work', () => {
  expect(shownSprint(source([S1, S2, S3], '05-20'))).toBe(1);
  expect(shownSprint(source([S1, S2, S3], '05-30'))).toBe(1);
  const undated = [S1, S2, S3].map((c) => ({ ...c, start: null, finish: null }));
  const cells = [[], [workItem(1)], [workItem(2)]];
  expect(
    shownSprint({ ...source(undated, '05-30'), model: { columns: undated, groups: [{ item: null, cells }] } }),
  ).toBe(1);
});

it('takes the earlier of two running sprints, whatever their order, as Azure DevOps does', () => {
  const long = sprint('Long', '05-10', '06-05');
  expect(shownSprint(source([long, S1, S2], '05-12'))).toBe(1);
  expect([...currentPaths(source([long, S1, S2], '05-20'))]).toEqual([long.path]);
});

it('gives each team its own current sprint, and the project that of the default team', () => {
  const week = sprint('Week', '05-18', '05-22');
  const teams = {
    fallback: 'Alpha',
    teams: [
      { team: 'Beta', iterations: [week] },
      { team: 'Alpha', iterations: [S1, S2] },
      { team: 'Gamma', iterations: [] },
    ],
    owner: new Map([
      [1, 'Beta'],
      [2, 'Gamma'],
    ]),
  };
  const project = source([week, S1, S2], '05-20', teams);
  expect(shownSprint(project)).toBe(2);
  expect([...currentPaths(project)].sort()).toEqual([S2.path, week.path]);
  const names = (id: number): string[] => teamSprints(project)(id).map((c) => c.name);
  expect([names(1), names(2), names(3)]).toEqual([
    ['Week', 'Unplanned'],
    ['S1', 'S2', 'Unplanned'],
    ['S1', 'S2', 'Unplanned'],
  ]);
});
