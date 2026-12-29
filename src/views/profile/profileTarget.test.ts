import { FluentProvider } from '@fluentui/react-components';
import { createElement, type ReactElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import shared from '../../../crates/adomap-core/testdata/process-diff.json';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProfileRole } from '../../api/generated/ProfileRole';
import { DEFAULT_SETTINGS, EMPTY_OVERLAY, projectEntry } from '../../domain/settings';
import { profileDifferences } from './profileDiff';
import * as edit from './profileEdit';
import { profileRows } from './profileList';
import {
  afterProcessChange,
  afterRefusal,
  afterSave,
  canMove,
  firstSetupTargets,
  hasChange,
  moveDraft,
  profileTargets,
  saveRequest,
  targetsWithDrafts,
  unsavedElsewhere,
  withDetected,
  withoutFound,
  withTeamHidden,
  type Editing,
} from './profileTarget';
import { ScopeChoice, UseProcessProfile } from './scopeChoice';

const base = { ...shared.base.profile, origin: { kind: 'detected' } } as unknown as Profile;
const profile = (id: string): Profile => ({ ...base, id, name: id, process_template_id: 't1' });
const entry = (id: string, profile_id: string | null = null, process_template_id = 't1') =>
  projectEntry(id, id.toUpperCase(), { profile_id, process_template_id });

interface World {
  role?: ProfileRole;
  used?: string;
  users?: Record<string, string[]>;
  reach?: string[];
  except?: string[];
  process?: string;
  template?: string;
}

// Project A is open. B, C and D use the same process.
function world({ role, used, users = {}, reach = [], except = [], process, template = 't1' }: World): AppSnapshot {
  const process_defaults: Record<string, string> = process ? { t1: process } : {};
  const settings = {
    ...DEFAULT_SETTINGS,
    projects: [entry('a', role === 'own' ? 'own' : null, template), entry('b'), entry('c'), entry('d')],
    active_project: 'a',
    process_defaults,
    default_profile_id: 'default',
  };
  return {
    settings,
    has_token: true,
    profile: used ? profile(used) : null,
    profile_source: used ? 'pinned' : null,
    ...(role && { profile_role: role }),
    process_projects: reach,
    process_exceptions: except,
    project_names: { a: 'A', b: 'B', c: 'C', d: 'D' },
    process_name: 'Agile Team',
    profiles: Object.entries(users).map(([id, projects]) => ({
      id,
      name: id,
      process_template_id: 't1',
      projects,
      current: { profile: profile(id), saved_by: 'Riley Sample', saved_at: 1 },
    })),
    data: null,
    fetched_at: null,
    warnings: [],
  };
}

const targets = (w: World) => profileTargets(world(w));
const shown = (w: World) => targets(w).map((t) => [t.label, t.hint, t.button, t.warning]);
const markup = (e: ReactElement) => renderToStaticMarkup(createElement(FluentProvider, null, e));

const UNKNOWN = ' Other projects in this process will use it too.';
const follows: World = {
  role: 'process',
  used: 'p',
  process: 'p',
  users: { p: ['a', 'b', 'c'], own: ['d'] },
  reach: ['a', 'b', 'c'],
  except: ['d'],
};
const owns: World = {
  role: 'own',
  used: 'own',
  process: 'p',
  users: { p: ['b', 'c'], own: ['a'] },
  reach: ['b', 'c'],
  except: ['a', 'd'],
};
const group: World = {
  role: 'shared',
  used: 's',
  process: 'p',
  users: { s: ['a', 'b', 'c'], p: ['d'] },
  reach: ['d'],
};

const at = (scope: Editing['scope'], drafts: Editing['drafts'] = {}, filter = ''): Editing => ({
  scope,
  drafts,
  overlay: filter ? { ...EMPTY_OVERLAY, wiql_filter: filter } : null,
});
const tried = (editing: Editing): Editing => ({ ...editing, tried: true });

describe('whom a profile is edited for', () => {
  it('puts this project first and says whom the process reaches', () => {
    expect(shown(follows)).toEqual([
      ['This project: A', 'Uses the process profile. Saving here gives A its own profile.', 'Save for A', null],
      [
        'The process: Agile Team',
        `Used by 3 projects: A, B and C.${UNKNOWN}`,
        'Save for 3 projects',
        'Saving updates these 3 projects at once. D uses another profile and will not change.',
      ],
    ]);
  });

  it('names the other projects that a save for the process does not change', () => {
    const [project, process] = shown(owns);
    expect(project?.[1]).toBe('Has its own profile. Changes affect A only.');
    expect(process?.[3]).toBe('Saving updates these 2 projects at once. D uses another profile and will not change.');
  });

  it('offers the group only to projects that share a profile on purpose', () => {
    expect(shown(group).map(([label, hint]) => [label, hint])).toEqual([
      ['This project: A', 'Saving here gives A its own profile. B and C will not change.'],
      ['All 3 projects sharing this profile', 'A, B and C'],
      ['The process: Agile Team', `Used by 1 project: D.${UNKNOWN}`],
    ]);
    expect(targets(group).map((t) => t.start?.id)).toEqual(['s', 's', 'p']);
    const unnamed = targets({ ...group, users: { s: ['x', 'y', 'z'], p: [] } });
    expect(unnamed[1]?.hint).toBe('3 projects');
  });

  it('says that the process has no profile yet, and what the collection default is', () => {
    const fallback = targets({ role: 'fallback', used: 'default', users: { default: ['a', 'b'] }, reach: ['a', 'b'] });
    expect(fallback.map((t) => t.hint)).toEqual([
      'Uses the collection default. Saving here gives A its own profile.',
      'No profile yet. Saving here creates it for 2 projects: A and B.' + UNKNOWN,
    ]);
    // The default can belong to another process, so it is neither shown nor taken for this one.
    expect(fallback.map((t) => t.start?.id)).toEqual(['default', undefined]);
    expect(fallback.map((t) => hasChange(t, {}))).toEqual([false, false]);
    const [project, process] = fallback;
    const drafts = { project: edit.setTypeHidden(profile('default'), 'Epic', true) };
    expect(project && process && canMove(fallback, at('process', drafts), project, process)).toBe(false);
    expect(project && process && canMove(fallback, at('project', { process: profile('new') }), process, project)).toBe(
      true,
    );
    const unknown = targets({
      role: 'process',
      used: 'default',
      users: { default: ['a'] },
      reach: ['a'],
      template: '',
    });
    expect(unknown.map((t) => t.label)).toEqual(['This project: A', 'The collection default']);
  });

  it('counts the projects whose names it does not know', () => {
    const w = { ...world({ ...follows, reach: ['x', 'y', 'z'] }), process_name: undefined };
    const [, process] = profileTargets(w);
    expect(process?.hint).toBe(`Used by 3 projects.${UNKNOWN}`);
    expect(process?.label).toBe('The process');
  });
});

describe('the version before', () => {
  it('is that of the profile in use, or the own profile from before the project went back', () => {
    const w = world(follows);
    const old = { profile: { ...profile('p'), name: 'before' }, saved_by: 'Jordan Dummy', saved_at: 2 };
    w.profiles = w.profiles.map((p) => (p.id === 'p' ? { ...p, previous: old } : p));
    const versions = () => profileTargets(w).map((t) => t.previous && [t.previous.profile.name, t.previous.formerOwn]); // prettier-ignore
    // The project follows the process: that version is not one of its own.
    expect(versions()).toEqual([null, ['before', false]]);
    const projects = (id: string) =>
      w.settings!.projects.map((p) => (p.id === 'a' ? { ...p, previous_profile_id: id } : p));
    w.settings = { ...w.settings!, projects: projects('own') };
    expect(versions()).toEqual([
      ['own', true],
      ['before', false],
    ]);
    w.settings = { ...w.settings, projects: projects('deleted') };
    expect(versions()[0]).toBeNull();
  });
});

describe('what is saved', () => {
  const request = (w: World, editing: Editing) => {
    const r = saveRequest(world(w), targets(w), editing);
    return r && [r.profile?.name ?? null, r.overlay?.wiql_filter ?? ''];
  };
  const elsewhere = (w: World, editing: Editing) => unsavedElsewhere(targets(w), editing).map((t) => t.scope);
  const changed = edit.setTypeHidden(profile('p'), 'Epic', true);

  it('is nothing without a change, and only the changes for the chosen target', () => {
    expect([request(follows, at('project')), request(follows, at('process'))]).toEqual([null, null]);
    const back = edit.setTypeHidden(changed, 'Epic', false);
    expect(request(follows, at('project', { project: back }))).toBeNull();
    expect(request(follows, at('process', { project: changed }))).toBeNull();
    expect(request(follows, at('project', { project: changed }))).toEqual(['p (A)', '']);
    expect(request(follows, at('process', { process: changed }))).toEqual(['p', '']);
    expect(elsewhere(follows, at('process', { project: changed }))).toEqual(['project']);
    expect(elsewhere(follows, at('project', { project: changed }))).toEqual([]);
    const [project, process] = targets(follows);
    const moves = (e: Editing) => !!project && !!process && canMove(targets(follows), e, project, process);
    const waiting = at('process', { project: changed });
    expect([moves(waiting), moves(tried(waiting))]).toEqual([true, false]);
  });

  it('takes the area path and the filter as a change of the project only, without a profile', () => {
    for (const w of [follows, owns, { ...follows, role: 'fallback' as const }])
      expect(request(w, at('project', {}, 'x'))).toEqual([null, 'x']);
    expect(request(follows, at('project', { project: changed }, 'x'))).toEqual(['p (A)', 'x']);
    expect(request(follows, at('process', {}, 'x'))).toBeNull();
    const both = at('process', { process: changed }, 'x');
    expect(request(follows, both)).toEqual(['p', '']);
    expect(afterSave(targets(follows), both, both.overlay)).toEqual(tried(at('project', {}, 'x')));
    expect(afterSave(targets(follows), at('project', {}, 'x'), null)).toBeNull();
    expect(elsewhere(follows, at('process', {}, 'x'))).toEqual(['project']);
  });

  it('gives a process without a profile what was detected, and the project its changes', () => {
    const found = { ...profile(''), name: 'Agile planning' };
    const own = edit.setTypeHidden(found, 'Epic', true);
    const save = (w: World, project: Profile) => {
      const editing = { ...at('project', { project }, 'x'), found: { profile: found, scope: 'project' as const } };
      const now = firstSetupTargets(world(w), targets(w), editing);
      const r = saveRequest(world(w), now, editing);
      return [now[0]?.button, r?.first?.name ?? null, r?.scope, r?.profile?.name];
    };
    const both = ['Save for A and the process', 'Agile planning', 'project', 'Agile planning (A)'];
    expect(save({}, own)).toEqual(both);
    expect(save({}, found)).toEqual(['Save for the process', null, 'process', 'Agile planning']);
    const fallback: World = { role: 'fallback', used: 'default', reach: ['a', 'b'] };
    expect(save(fallback, found)).toEqual(['Save for 2 projects', null, 'process', 'Agile planning']);
    // It would keep its own old profile if only the process got the new one.
    const owner: World = { role: 'own', used: 'own', reach: ['b'] };
    expect(save(owner, found)).toEqual(both);
    // Changed back to its own: there is nothing to save for the project.
    expect(save(owner, profile('own'))).toEqual(['Save for the process', null, 'process', 'Agile planning']);
    // Somebody else gave the process a profile in the meantime: that one stays.
    expect(save(follows, own)).toEqual(['Save for A', null, 'project', 'Agile planning']);
    // A collection default is not what was detected for one process.
    expect(save({ template: '' }, own)).toEqual(['Save for A', null, 'project', 'Agile planning']);
    const start = withDetected(at('project'), found, true);
    expect([start.scope, start.found?.scope, moveDraft(start, 'process', 'project').found?.scope]).toEqual([
      'process',
      'process',
      'project',
    ]);
  });

  it('drops the drafts that were made for another process when the project moved', () => {
    const drafts = { project: changed, shared: changed, process: changed };
    const found = { profile: changed, scope: 'process' as const };
    const editing = { ...at('process', drafts, 'x'), found };
    expect(afterProcessChange(editing, false)).toEqual(at('project', {}, 'x'));
    // It keeps the profile that it is pinned to.
    expect(afterProcessChange(editing, true)).toEqual(at('project', { project: changed, shared: changed }, 'x'));
    expect(afterProcessChange({ ...editing, found: { ...found, scope: 'project' } }, true).drafts).toEqual({
      shared: changed,
    });
  });

  it('hides the levels that the team hides in the project, also when the profile is for the process', () => {
    const found = { ...profile(''), name: 'Agile planning' };
    const types = found.levels[0]!.types;
    const fallback: World = { role: 'fallback', used: 'default', reach: ['a', 'b'] };
    const editing = withTeamHidden(withDetected(at('project'), found, false), EMPTY_OVERLAY, types);
    const r = saveRequest(world(fallback), targets(fallback), editing);
    expect([r?.scope, r?.profile, r?.overlay]).toEqual([
      'process',
      expect.objectContaining({ hidden_types: found.hidden_types }),
      { ...EMPTY_OVERLAY, hidden_types: types },
    ]);
    expect(elsewhere(fallback, editing)).toEqual([]);
    // Without a detection, a hidden level is a change of the project only.
    const alone = { ...at('process'), overlay: { ...EMPTY_OVERLAY, hidden_types: types } };
    expect(saveRequest(world(follows), targets(follows), alone)).toBeNull();
    expect(elsewhere(follows, alone)).toEqual(['project']);
    expect(saveRequest(world(follows), targets(follows), { ...alone, scope: 'project' })).toMatchObject({
      profile: null,
      overlay: alone.overlay,
    });
    // A preset takes the place of the detection.
    expect(withoutFound(editing, EMPTY_OVERLAY)).toEqual({ ...at('process', { process: found }), overlay: null });
  });

  it('saves nothing for an own profile that is in no list until something changes', () => {
    expect(request({ role: 'own', used: 'own' }, at('project'))).toBeNull();
    expect(request({}, at('project', { project: changed }))).toEqual(['p', '']);
  });

  it('keeps the changes for a group that the project left, and offers them to the project', () => {
    const before = targets(group);
    const left = afterSave(before, at('project', { project: changed, shared: changed }), null);
    expect(left).toEqual(tried(at('shared', { shared: changed })));
    const now = targetsWithDrafts(targets(owns), left?.drafts ?? {});
    expect(now.map((t) => [t.scope, !!t.gone])).toEqual([
      ['project', false],
      ['shared', true],
      ['process', false],
    ]);
    expect(saveRequest(world(owns), now, left ?? at('project'))).toBeNull();
    const [project, gone] = now;
    expect(project && gone && canMove(now, at('project', { shared: changed }), gone, project)).toBe(true);
    expect(project && gone && canMove(now, at('project', { shared: changed, project: changed }), gone, project)).toBe(
      false,
    );
  });

  it('keeps every change when a save is refused, and no draft without one', () => {
    const drafts = { project: changed, shared: changed, process: profile('p') };
    expect(afterRefusal(targets(group), at('shared', drafts))).toEqual(
      tried(at('shared', { project: changed, shared: changed })),
    );
  });

  it('keeps new fields of this visit for the process, without a copy for the project', () => {
    const w = world(follows);
    w.profile = { ...profile('p'), fields: { ...base.fields, activated_date: 'Synthetic.Activated' } };
    expect(profileTargets(w).map((t) => hasChange(t, {}))).toEqual([false, true]);
  });
});

describe('the dialog', () => {
  it('shows the choice with the warning for the chosen target', () => {
    const choice = (scope: 'project' | 'process', projectOnly = false) =>
      markup(createElement(ScopeChoice, { targets: targets(follows), scope, projectOnly, onPick: () => {} }));
    expect(choice('project')).not.toContain('Saving updates');
    expect(choice('process')).toContain('Saving updates these 3 projects at once.');
    expect(choice('process')).toMatch(/<input[^>]*checked=""[^>]*value="process"/);
    expect(choice('project', true)).toContain('A preset or an import is for one project only.');
  });

  it('lists what a project loses when it goes back to the process', () => {
    const [level] = base.levels;
    let own = edit.renameLevel(base, 0, 'Aims');
    own = edit.setTypeHidden(own, level?.types[0] ?? '', true);
    own = edit.setCategoryByName(own, 'New', 'completed');
    own = edit.setField(edit.moveType(own, 'Story', 0), 'points', 'Synthetic.Size');
    const differences = profileDifferences(own, base);
    expect(differences.map((d) => d.what)).toEqual([
      'Level 1 name',
      'Level of Story',
      'Epic is hidden',
      'State New counts as',
      'Field Points',
    ]);
    expect(profileDifferences(base, { ...base, name: 'Other' })).toEqual([]);
    const html = markup(
      createElement(UseProcessProfile, {
        project: 'A',
        differences,
        unsaved: true,
        busy: false,
        error: null,
        onKeep: () => {},
        onUse: () => {},
      }),
    );
    expect(html).toContain('A now');
    expect(html).toContain('Your unsaved changes for A will be lost.');
  });

  it('lists the profiles of a process before those of projects', () => {
    const w = world({ ...follows, users: { ...follows.users, a1: [], default: [] } });
    w.profiles.reverse();
    w.settings!.projects[1]!.previous_profile_id = 'former';
    w.profiles.push({ id: 'former', name: 'former', process_template_id: 't1', projects: [] });
    expect(profileRows(w).map((r) => [r.profile.id, r.kind])).toEqual([
      ['p', 'Process profile: Agile Team'],
      ['default', ''],
      ['a1', 'Not used'],
      ['own', 'Own profile'],
      ['former', 'Former profile of B'],
    ]);
  });
});
