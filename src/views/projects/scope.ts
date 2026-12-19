import type { TeamInfo } from '../../api/generated/TeamInfo';
import { teamOptions } from '../../domain/projects';
import { activeProject, isProvisional } from '../../domain/settings';
import type { AppState, Store } from '../../state/store';
import { h } from '../shared/dom';
import { pendingSelect, type Picker } from './switcher';

/** A failed team list is asked again this long after the failure. */
const RETRY_MS = 60_000;

/** A project's team list: loading, loaded, or failed (asked again later). */
type Teams = 'loading' | TeamInfo[] | 'failed';

/**
 * The scope switch of the toolbar: the active project's whole project or one of its
 * teams (`Store.switchTeam`: saved, in the web extension per user in this browser, then
 * refreshed). The team lists are loaded once per project
 * (`list_teams`). Until the list is known, or if it failed, it offers the whole project and the
 * saved team; a failed list is asked again quietly a minute later.
 */
export function scopeSwitch(store: Store): Picker & { forgetTeams(): void } {
  const teams = new Map<string, Teams>();
  const current = (): string => activeProject(store.get().snapshot?.settings)?.team ?? '';
  const { pick, show } = pendingSelect('Scope', (team) => store.switchTeam(team), current);
  const el = h('span', { class: 'switcher scope' }, pick);
  let shown = '';

  function load(projectId: string): void {
    teams.set(projectId, 'loading');
    void store.listTeams(projectId).then((t) => {
      teams.set(projectId, Array.isArray(t) ? t : 'failed');
      if (!Array.isArray(t))
        setTimeout(() => {
          teams.delete(projectId);
          update(store.get());
        }, RETRY_MS);
      update(store.get());
    });
  }

  /** The connection the team lists were read from: other server or collection, other lists. */
  let connection = '';

  function update(state: AppState): void {
    const conn = state.snapshot?.settings?.connection;
    const connKey = JSON.stringify([conn?.server_url, conn?.collection]);
    if (connKey !== connection) {
      connection = connKey;
      teams.clear();
    }
    const project = activeProject(state.snapshot?.settings);
    // A project whose GUID is unknown has no team list yet.
    const id = project && !isProvisional(project.id) ? project.id : null;
    const list = id ? teams.get(id) : undefined;
    if (id && list === undefined) load(id);
    el.hidden = !project;
    if (!project) return;
    // Until the list is known (or after it failed): the whole project and the saved team.
    const options = teamOptions(Array.isArray(list) ? list : [], project.team);
    const key = JSON.stringify([project.id, options]);
    if (key !== shown) {
      shown = key;
      pick.replaceChildren(...options.map(([v, label]) => h('option', { value: v }, label)));
    }
    show(state);
  }

  return {
    el,
    update,
    /** Reads the team lists again on the next update (after the Projects dialog saved). */
    forgetTeams(): void {
      teams.clear();
      update(store.get());
    },
  };
}
