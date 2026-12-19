import { describe, expect, it } from 'vitest';
import type { ProjectInfo } from '../api/generated/ProjectInfo';
import { projectRows, untrackedProjects, withTrackedProjects, type ProjectPick } from './projects';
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
    const next = withTrackedProjects(settings, rows, picks);
    expect(next.projects.map((p) => [p.id, p.team, p.profile_id, p.process_template_id])).toEqual([
      ['a', 'Blue', 'p', ''],
      ['local-gone', '', null, ''],
      ['c', '', null, 't1'],
    ]);
    expect(next.active_project).toBe('a');
    expect(untrackedProjects(settings, next).map((p) => p.name)).toEqual(['Beta']);
  });

  it('changes nothing without picks', () => {
    const next = withTrackedProjects(settings, projectRows(settings, server), new Map());
    expect(next).toEqual(settings);
  });
});
