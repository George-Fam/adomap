import { describe, expect, it } from 'vitest';
import type { AppSnapshot } from '../api/generated/AppSnapshot';
import type { Profile } from '../api/generated/Profile';
import type { ProfileRole } from '../api/generated/ProfileRole';
import type { ProfileSource } from '../api/generated/ProfileSource';
import {
  DEFAULT_SETTINGS,
  EMPTY_OVERLAY,
  isServicesHost,
  profileNotice,
  scopeWithoutAsking,
  servicesOrganization,
} from './settings';

const project = (id: string, template: string) => ({
  id,
  name: id.toUpperCase(),
  team: '',
  lane_teams: [],
  profile_id: null,
  process_template_id: template,
  overlay: EMPTY_OVERLAY,
  team_units: {},
});

const snap = (active: string, source: ProfileSource, users: string[]): AppSnapshot => ({
  settings: {
    ...DEFAULT_SETTINGS,
    projects: [project('a', 't1'), project('b', 't1'), project('c', 't2')],
    active_project: active,
  },
  has_token: true,
  profile: { id: 'p', name: 'Agile' } as Profile,
  profile_source: source,
  profiles: [{ id: 'p', name: 'Agile', process_template_id: 't1', projects: users }],
  data: null,
  fetched_at: null,
  warnings: [],
});

describe('profileNotice', () => {
  it('counts the other projects sharing the profile', () => {
    expect(profileNotice(snap('b', 'process_default', ['a', 'b']))?.text).toBe(
      'Uses profile "Agile", shared with 1 other project.',
    );
    expect(profileNotice(snap('a', 'pinned', ['a']))?.text).toBe('Uses profile "Agile".');
  });

  it('offers a choice when the process has no profile', () => {
    expect(profileNotice(snap('c', 'collection_default', ['a', 'b', 'c']))).toEqual({
      kind: 'unknown_process',
      text: 'C has no profile for its process yet. Using collection default "Agile".',
      templateId: 't2',
      profileId: 'p',
    });
  });

  it('says nothing without a resolved profile (the web extension)', () => {
    expect(profileNotice({ ...snap('a', 'pinned', ['a']), profile_source: null })).toBeNull();
  });
});

describe('scopeWithoutAsking', () => {
  const role = (profile_role: ProfileRole, users: string[]) =>
    scopeWithoutAsking({ ...snap('a', 'pinned', users), profile_role }, false);

  it('asks only when the profile reaches other projects', () => {
    expect([role('process', ['a', 'b']), role('shared', ['a', 'b'])]).toEqual([null, null]);
    expect([role('process', ['a']), role('shared', ['a']), role('own', ['a'])]).toEqual([
      'process',
      'project',
      'project',
    ]);
  });

  it('gives a process its first profile only when no other project changes with it', () => {
    expect(scopeWithoutAsking(null, false)).toBe('process');
    expect(role('fallback', ['a', 'b'])).toBe('project');
  });

  it('saves a preset or an import for the project', () => {
    expect(scopeWithoutAsking(null, true)).toBe('project');
    const shared = { ...snap('a', 'pinned', ['a', 'b']), profile_role: 'process' as const };
    expect(scopeWithoutAsking(shared, true)).toBe('project');
  });
});

describe('Azure DevOps Services addresses', () => {
  const split = (collection: string) => ({ server_url: 'https://dev.azure.com', collection });

  it('splits an organization URL into server and collection', () => {
    expect(servicesOrganization('https://dev.azure.com/example-org')).toEqual(split('example-org'));
    expect(servicesOrganization(' https://dev.azure.com/example-org/ ')).toEqual(split('example-org'));
    expect(servicesOrganization('https://example-org.visualstudio.com')).toEqual(split('example-org'));
    expect(servicesOrganization('https://Example.VisualStudio.com/DefaultCollection/')).toEqual(split('example'));
  });

  it('leaves anything else as typed', () => {
    for (const url of [
      'https://dev.azure.com',
      'https://dev.azure.com/org/Project',
      'http://org.visualstudio.com',
      'https://org.visualstudio.com/Project',
      'https://app.vssps.visualstudio.com',
      'https://org.visualstudio.com:8443',
      'https://user:pw@org.visualstudio.com',
      'https://dev.azure.com/-org',
      'https://dev.azure.com/org?x=1',
      'https://tfs.example.com/tfs',
      'not a url',
      '',
    ]) {
      expect(servicesOrganization(url), url).toBeNull();
    }
  });

  it('tells Services hosts from a server', () => {
    expect(isServicesHost('https://dev.azure.com')).toBe(true);
    expect(isServicesHost('https://org.visualstudio.com/')).toBe(true);
    expect(isServicesHost('https://tfs.example.com/tfs')).toBe(false);
    expect(isServicesHost('https://dev.azure.com.example.com')).toBe(false);
    expect(isServicesHost('')).toBe(false);
  });
});
