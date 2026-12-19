import { describe, expect, it } from 'vitest';
import shared from '../../crates/adomap-core/testdata/profile-rules.json';
import {
  adoptProfiles,
  checkDelete,
  fillDefaults,
  IN_USE,
  prepareSave,
  resolveProfile,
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
  profile?: RuleProfile;
  profile_id?: string;
  template?: string;
  profiles?: RuleProfile[];
  migrated?: string[];
  expected: unknown;
}

/** What the Rust test (`profile_rules.rs`) compares, in the shape of `expected`. */
function run(c: Case): unknown {
  const projects = c.projects ?? [];
  const exists = (id: string) => !!c.any || c.saved.includes(id);
  switch (c.rule) {
    case 'resolve':
      return projects.map((p) => {
        const r = resolveProfile(c.defaults, p, exists);
        return r ? { profile_id: r.profileId, source: r.source } : null;
      });
    case 'prepare_save': {
      const project = projects[0];
      if (!project || !c.profile) throw new Error('needs a project and a profile');
      const { pin, processTemplateId } = prepareSave(c.defaults, project, c.profile, exists);
      return { pin, process_template_id: processTemplateId };
    }
    case 'fill_defaults':
      return fillDefaults(c.defaults, c.profile_id ?? '', c.template ?? '', exists);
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
