import { describe, expect, it } from 'vitest';
import type { SaveScope } from '../api/generated/SaveScope';
import { isAppError } from '../api/client';
import shared from '../../crates/adomap-core/testdata/profile-rules.json';
import {
  adoptProfiles,
  asksProfile,
  checkDelete,
  IN_USE,
  planSave,
  previousPin,
  processExceptions,
  processReach,
  profileRole,
  resolveProfile,
  withProcessProfile,
  type ProfileDefaults,
  type RuleProfile,
  type RuleProject,
} from './profileRules';

interface Case {
  name: string;
  rule: string;
  defaults: ProfileDefaults;
  projects?: RuleProject[];
  saved: string[];
  any?: boolean;
  scope?: SaveScope;
  profile_id?: string;
  profiles?: RuleProfile[];
  migrated?: string[];
  expected: unknown;
}

function run(c: Case): unknown {
  const projects = c.projects ?? [];
  const exists = (id: string) => !!c.any || c.saved.includes(id);
  switch (c.rule) {
    case 'resolve':
      return projects.map((p) => {
        const r = resolveProfile(c.defaults, p, exists);
        return r ? { profile_id: r.profileId, source: r.source } : null;
      });
    case 'save': {
      const project = projects[0];
      if (!project || !c.scope) throw new Error('needs a project and a scope');
      const role = profileRole(c.defaults, projects, project, exists);
      const used = (d: ProfileDefaults, list: RuleProject[]) =>
        list.map((p) => resolveProfile(d, p, (id) => id === 'new' || exists(id))?.profileId ?? null);
      let plan;
      try {
        plan = planSave(c.defaults, projects, project, c.scope, exists);
      } catch (e) {
        return { role, refused: isAppError(e) && e.message };
      }
      const saved = plan.target ?? 'new';
      const defaults = plan.point ? withProcessProfile(c.defaults, project, saved) : c.defaults;
      const after = used(
        defaults,
        projects.map((p) => (plan.pin && p === project ? { ...p, profile_id: saved } : p)),
      );
      if (c.scope === 'process') {
        const changed = projects.filter((_, i) => after[i] === saved).map((p) => p.id);
        expect(processReach(c.defaults, projects, project, exists), c.name).toEqual(changed);
      }
      return { role, saved, pin: plan.pin, before: used(c.defaults, projects), after };
    }
    case 'exceptions': {
      const project = projects[0];
      if (!project) throw new Error('needs a project');
      return processExceptions(c.defaults, projects, project, exists);
    }
    case 'ask': {
      const project = projects[0];
      if (!project) throw new Error('needs a project');
      return asksProfile(c.defaults, projects, project, exists);
    }
    case 'pin': {
      const project = projects[0];
      if (!project) throw new Error('needs a project');
      return { previous: previousPin(c.defaults, projects, project, c.profile_id ?? null, exists) };
    }
    case 'adopt': {
      const r = adoptProfiles(c.defaults, projects, c.profiles ?? [], c.migrated ?? [], exists);
      return { process_defaults: r.processDefaults, adopted: r.adopted };
    }
    case 'delete':
      try {
        checkDelete(c.defaults, projects, c.profile_id ?? '', exists);
        return { refused: false };
      } catch (e) {
        expect(e).toEqual({ code: 'invalid_input', message: IN_USE });
        return { refused: true };
      }
    default:
      throw new Error(`unknown rule ${c.rule}`);
  }
}

describe('profile rules', () => {
  it('match the Rust rules on the shared cases', () => {
    const cases = shared.cases as Case[];
    expect(cases.length).toBeGreaterThan(0);
    for (const c of cases) expect(run(c), c.name).toEqual(c.expected);
  });
});
