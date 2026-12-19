import type { TeamInfo } from '../../api/generated/TeamInfo';
import { teamOptions } from '../../domain/projects';
import { activeProject } from '../../domain/settings';
import type { AppState, Store } from '../../state/store';
import { h } from '../shared/dom';
import { pendingSelect, type Picker } from './switcher';

/** A failed team list is asked again on a later update, no sooner than this. */
const RETRY_MS = 60_000;

/** A project's team list: loading, loaded, or failed at a time (ms). */
type Teams = 'loading' | TeamInfo[] | { failedAt: number };

/**
 * The scope switch of the toolbar: the active project's whole project or one of its
 * teams (`Store.switchTeam`: saved, in the web extension per user in this browser, then
 * refreshed). The team lists are loaded once per project
 * (`list_teams`). Hidden until the active project's list is loaded; a failed list is asked again
 * quietly on a later update.
 */
export function scopeSwitch(store: Store): Picker {
  const teams = new Map<string, Teams>();
  const current = (): string => activeProject(store.get().snapshot?.settings)?.team ?? '';
  const { pick, show } = pendingSelect('Scope', (team) => store.switchTeam(team), current);
  const el = h('span', { class: 'switcher scope' }, pick);
  let shown = '';

  function load(projectId: string): void {
    teams.set(projectId, 'loading');
    void store.listTeams(projectId).then((t) => {
      teams.set(projectId, Array.isArray(t) ? t : { failedAt: Date.now() });
      update(store.get());
    });
  }

  function update(state: AppState): void {
    const project = activeProject(state.snapshot?.settings);
    // A project whose GUID is unknown has no team list yet.
    const id = project && !project.id.startsWith('local-') ? project.id : null;
    const list = id ? teams.get(id) : undefined;
    if (
      id &&
      (list === undefined || (typeof list === 'object' && 'failedAt' in list && Date.now() - list.failedAt > RETRY_MS))
    )
      load(id);
    const known = Array.isArray(list) ? list : null;
    el.hidden = !project || !known;
    if (!project || !known) return;
    const options = teamOptions(known, project.team);
    const key = JSON.stringify([project.id, options]);
    if (key !== shown) {
      shown = key;
      pick.replaceChildren(...options.map(([v, label]) => h('option', { value: v }, label)));
    }
    show(state);
  }

  return { el, update };
}
