import type { Profile } from '../api/generated/Profile';
import type { ProjectOverlay } from '../api/generated/ProjectOverlay';

const union = (a: readonly string[], b: readonly string[]): string[] => [...new Set([...a, ...b])];

/**
 * The profile as this project shows it: its settings hide types and states too, as in the request
 * (`visible_types` in `crates/adomap-core/src/azure_devops/fetch.rs`). To draw and count only: never
 * edit or save it.
 */
export function shownProfile(profile: Profile, overlay: ProjectOverlay | null | undefined): Profile {
  // Documents of older versions can lack the lists.
  const { hidden_types: types = [], hidden_states: states = [] }: Partial<ProjectOverlay> = overlay ?? {};
  if (types.length === 0 && states.length === 0) return profile;
  return {
    ...profile,
    hidden_types: union(profile.hidden_types, types),
    hidden_states: union(profile.hidden_states, states),
  };
}

/** Hides types in one project, or shows them again. The profile stays as it is. */
export function hideInProject(overlay: ProjectOverlay, types: readonly string[], hidden: boolean): ProjectOverlay {
  const others = overlay.hidden_types.filter((t) => !types.includes(t));
  return { ...overlay, hidden_types: hidden ? union(overlay.hidden_types, types) : others };
}
