import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectEntry } from '../../api/generated/ProjectEntry';
import type { Settings } from '../../api/generated/Settings';
import { activeProject } from '../../domain/settings';
import { nameList } from './profileTarget';

export interface CopySource {
  id: string;
  name: string;
  profile: Profile;
}

export interface SetUp {
  projectId: string;
  project: string;
  processId: string;
  // Null while it is not known.
  process: string | null;
  processProfile: Profile;
  // The projects that use the process profile already.
  sharedWith: string;
  sources: CopySource[];
}

/** The question for a new project. Null: there is nothing to ask. */
export function setUpQuestion(snap: AppSnapshot | null): SetUp | null {
  const project = activeProject(snap?.settings);
  if (!snap?.profile || !project?.ask_profile || snap.profile_role !== 'process') return null;
  const names = snap.project_names ?? {};
  const byName = (a: string, b: string) => a.localeCompare(b);
  const sources = (snap.process_exceptions ?? [])
    .flatMap((id): CopySource[] => {
      const profile = snap.profiles.find((p) => p.projects.includes(id))?.current?.profile;
      const name = names[id];
      return id !== project.id && name && profile ? [{ id, name, profile }] : [];
    })
    .sort((a, b) => byName(a.name, b.name));
  if (sources.length === 0) return null;
  const others = (snap.process_projects ?? []).filter((id) => id !== project.id);
  const known = others.flatMap((id) => names[id] ?? []).sort(byName);
  return {
    projectId: project.id,
    project: project.name,
    processId: project.process_template_id,
    process: snap.process_name ?? null,
    processProfile: snap.profile,
    sharedWith: others.length > 0 ? nameList(known, others.length) : '',
    sources,
  };
}

/**
 * What became of a question that is on the screen. `gone`: another project is active, the project moved to another
 * process, or its process has no profile any more. The question stays when the last other profile goes away: the page still has the profile to copy.
 */
export function setUpState(snap: AppSnapshot | null, q: SetUp): 'open' | 'answered' | 'gone' {
  const project = activeProject(snap?.settings);
  const role = snap?.profile_role;
  const same = project?.id === q.projectId && project.process_template_id === q.processId;
  if (!same || !snap?.profile || role === 'fallback') return 'gone';
  return project.ask_profile && role === 'process' ? 'open' : 'answered';
}

/** What the project saves when it copies: its own profile, named like the other copies. */
export const copyFor = (q: SetUp, source: CopySource): Profile => ({
  ...source.profile,
  name: `${q.processProfile.name} (${q.project})`,
});

/** The settings with the answer "use the process profile". */
export function withAnswer(settings: Settings, projectId: string): Settings {
  const answered = ({ ask_profile: _, ...p }: ProjectEntry): ProjectEntry => p;
  return { ...settings, projects: settings.projects.map((p) => (p.id === projectId ? answered(p) : p)) };
}
