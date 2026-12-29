import type { Level } from '../../api/generated/Level';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { SaveScope } from '../../api/generated/SaveScope';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import { hideInProject } from '../../domain/projectView';
import { activeProject, EMPTY_OVERLAY } from '../../domain/settings';
import type { SaveRequest } from './profileTarget';

// `some`: the project hides a part of its types, for example after a type moved to another level.
// `profile`: the profile hides all its types, so no project shows it.
export type LevelView = 'shown' | 'some' | 'hidden' | 'profile';

export function levelView(level: Level, profile: Profile, overlay: ProjectOverlay): LevelView {
  const left = level.types.filter((t) => !profile.hidden_types.includes(t));
  const here = level.types.filter((t) => overlay.hidden_types.includes(t));
  if (here.length === 0) return left.length === 0 && level.types.length > 0 ? 'profile' : 'shown';
  return left.every((t) => here.includes(t)) ? 'hidden' : 'some';
}

const showsSomething = (level: Level, profile: Profile, overlay: ProjectOverlay): boolean =>
  level.types.length > 0 && ['shown', 'some'].includes(levelView(level, profile, overlay));

/** The only level that the project still shows. */
export function lastShown(profile: Profile, overlay: ProjectOverlay): Level | null {
  const shown = profile.levels.filter((l) => showsSomething(l, profile, overlay));
  return shown.length === 1 ? (shown[0] ?? null) : null;
}

const showsLevels = (p: Profile, overlay: ProjectOverlay): boolean =>
  p.levels.some((l) => showsSomething(l, p, overlay));

/**
 * Whether the project would show no level after this save, though it does now. The profile in the dialog can be another
 * one than the project will use, so hiding a level is not the only way there.
 */
export function hidesEverything(snap: AppSnapshot | null, { profile, overlay, scope }: SaveRequest): boolean {
  const project = activeProject(snap?.settings);
  if (!snap || !project) return false;
  const now = snap.profile;
  const reached = scope !== 'process' || !now || !!snap.process_projects?.includes(project.id);
  const next = reached && profile ? profile : now;
  if (!next || showsLevels(next, overlay ?? project.overlay)) return false;
  // A first detection can come without any level.
  return now ? showsLevels(now, project.overlay) : next.levels.length > 0;
}

/** The other projects that show a level now and would show none after this save, by id. */
export function leftWithoutLevels(snap: AppSnapshot, profile: Profile, scope: SaveScope): string[] {
  const using = (id: string) => snap.profiles.find((p) => p.projects.includes(id));
  const active = snap.settings?.active_project ?? '';
  const group = using(active)?.projects ?? [];
  const reached = scope === 'process' ? (snap.process_projects ?? []) : scope === 'shared' ? group : [];
  return reached.filter((id) => {
    const overlay = { ...EMPTY_OVERLAY, hidden_types: snap.project_hidden_types?.[id] ?? [] };
    const now = using(id)?.current?.profile;
    return id !== active && !showsLevels(profile, overlay) && (!now || showsLevels(now, overlay));
  });
}

/** The types of a team's hidden levels that the project does not hide yet. None if no level would be left. */
export function newlyHidden(profile: Profile, overlay: ProjectOverlay, types: readonly string[]): string[] {
  const next = hideInProject(overlay, types, true);
  if (!showsLevels(profile, next)) return [];
  return types.filter((t) => !overlay.hidden_types.includes(t));
}
