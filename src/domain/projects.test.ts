import { describe, expect, it } from 'vitest';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import {
  planTracking,
  projectRows,
  teamOptions,
  untrackedProjects,
  withTrackedProjects,
  type ProjectPick,
} from './projects';
import { DEFAULT_SETTINGS, projectEntry } from './settings';

const info = (id: string, name: string): ProjectInfo => ({
  id,
  name,
  process_template_id: 'T1',
  process_name: 'Synthetic',
});

describe('withTrackedProjects', () => {
  const settings = {
    ...DEFAULT_SETTINGS,
    projects: [
      projectEntry('a', 'Alpha', { profile_id: 'p' }),
      projectEntry('local-beta', 'Beta'),
      projectEntry('local-gone', 'Gone'),
    ],
    active_project: 'local-beta',
  };
  const server = [info('A', 'Alpha'), info('b', 'BETA'), info('c', 'Gamma')];

  it('matches rows by id or name, and lists tracked projects the server does not name', () => {
    const rows = projectRows(settings, server);
    expect(rows.map((r) => [r.id, r.guid, r.entry?.name ?? null, r.listed])).toEqual([
      ['a', 'a', 'Alpha', true],
      ['local-beta', 'b', 'Beta', true],
      ['c', 'c', null, true],
      ['local-gone', '', 'Gone', false],
    ]);
  });

  it('keeps entries, adds new ones with their GUID and process, drops untracked, and moves the active one', () => {
    const rows = projectRows(settings, server);
    const picks = new Map<string, ProjectPick>([
      ['a', { tracked: true, team: 'Blue' }],
      ['local-beta', { tracked: false, team: '' }],
      ['c', { tracked: true, team: '' }],
    ]);
    const plan = planTracking(settings, rows, picks);
    const next = plan.next;
    expect(next.projects.map((p) => [p.id, p.team, p.profile_id, p.process_template_id])).toEqual([
      ['a', 'Blue', 'p', 't1'],
      ['local-gone', '', null, ''],
      ['c', '', null, 't1'],
    ]);
    expect(next.active_project).toBe('a');
    expect(untrackedProjects(settings, plan).map((p) => p.name)).toEqual(['Beta']);
  });

  it('without picks, only gives a provisional entry the GUID and process of its server project', () => {
    const plan = planTracking(settings, projectRows(settings, server), new Map());
    const next = plan.next;
    expect(next.projects.map((p) => [p.id, p.process_template_id])).toEqual([
      ['a', 't1'],
      ['b', 't1'],
      ['local-gone', ''],
    ]);
    expect(next.active_project).toBe('b');
    expect(untrackedProjects(settings, plan)).toEqual([]);
  });

  it('lists an untracked provisional entry as dropped even if a kept entry has its name', () => {
    const two = {
      ...DEFAULT_SETTINGS,
      projects: [projectEntry('a', 'Foo'), projectEntry('local-foo', 'Foo')],
      active_project: 'a',
    };
    const rows = projectRows(two, [info('a', 'Foo')]);
    const plan = planTracking(two, rows, new Map([['local-foo', { tracked: false, team: '' }]]));
    expect(untrackedProjects(two, plan).map((p) => p.id)).toEqual(['local-foo']);
  });

  it('keeps a renamed project on its GUID when a new project takes its old name', () => {
    const renamed = {
      ...DEFAULT_SETTINGS,
      projects: [projectEntry('a', 'Foo', { team: 'Blue', profile_id: 'p' })],
      active_project: 'a',
    };
    const rows = projectRows(renamed, [info('n', 'Foo'), info('a', 'Bar')]);
    expect(rows.map((r) => [r.id, r.name, r.entry?.id ?? null])).toEqual([
      ['n', 'Foo', null],
      ['a', 'Bar', 'a'],
    ]);
    const next = withTrackedProjects(renamed, rows, new Map([['n', { tracked: true, team: '' }]]));
    expect(next.projects.map((p) => [p.id, p.name])).toEqual([
      ['a', 'Bar'],
      ['n', 'Foo'],
    ]);
    expect([next.projects[0]?.team, next.projects[0]?.profile_id]).toEqual(['Blue', 'p']);
    expect(next.active_project).toBe('a');
  });
});

describe('teamOptions', () => {
  const teams = [
    { id: '2', name: 'Platform', is_default: false },
    { id: '1', name: 'Atlas Team', is_default: true },
  ];
  it('lists the whole project, then the teams by name, the default one marked and stored by name', () => {
    expect(teamOptions(teams, 'Atlas Team')).toEqual([
      ['', 'Whole project'],
      ['Atlas Team', 'Atlas Team (default)'],
      ['Platform', 'Platform'],
    ]);
  });
  it('keeps a saved team the list does not name', () => {
    expect(teamOptions([], 'Gone')).toEqual([
      ['', 'Whole project'],
      ['Gone', 'Gone'],
    ]);
  });
});
