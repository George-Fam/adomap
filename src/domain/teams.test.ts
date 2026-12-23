import { describe, expect, it } from 'vitest';
import type { Snapshot } from '../api/generated/Snapshot';
import { listedTeam } from './teams';

const withTeams = (...teams: string[]): Snapshot =>
  ({ items: [], teams: teams.map((team) => ({ project: 'P', team, iterations: [] })) }) as unknown as Snapshot;

describe('listedTeam', () => {
  it('names the main team only when other teams are loaded as lanes', () => {
    expect(listedTeam(withTeams('A', 'B', 'C'), false)).toBe('A');
    expect(listedTeam(withTeams('A'), false)).toBeNull();
    expect(listedTeam(withTeams(), false)).toBeNull();
  });

  it('names no team in Whole project, with or without lanes', () => {
    expect(listedTeam(withTeams('A', 'B'), true)).toBeNull();
    expect(listedTeam(withTeams(), true)).toBeNull();
  });
});
