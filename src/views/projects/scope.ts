import type { TeamInfo } from '../../api/generated/TeamInfo';
import { teamOptions } from '../../domain/projects';
import { activeProject, isProvisional } from '../../domain/settings';
import { MAX_LANES } from '../../domain/teams';
import type { AppState, Store } from '../../state/store';
import { button, h } from '../shared/dom';
import { plural } from '../shared/format';
import { pendingSelect, type Picker } from './switcher';

/** A failed team list is asked again this long after the failure. */
const RETRY_MS = 60_000;

/** A project's team list: loading, loaded, or failed (asked again later). */
type Teams = 'loading' | TeamInfo[] | 'failed';

/**
 * The scope switch of the toolbar: the active project's whole project or one of its
 * teams (`Store.switchTeam`: saved, in the web extension per user in this browser, then
 * refreshed), and the other teams fetched with it, one Roadmap lane each (`Store.switchLanes`,
 * #153: at most `MAX_LANES` teams in all). The team lists are loaded once per project
 * (`list_teams`). Until the list is known, or if it failed, it offers the whole project and the
 * saved teams; a failed list is asked again quietly a minute later.
 */
export function scopeSwitch(store: Store): Picker & { forgetTeams(): void } {
  const teams = new Map<string, Teams>();
  const current = (): string => activeProject(store.get().snapshot?.settings)?.team ?? '';
  const { pick, show } = pendingSelect('Scope', (team) => store.switchTeam(team), current);
  const lanes = lanePicker(store);
  const el = h('span', { class: 'switcher scope' }, pick, lanes.el);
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
    lanes.update(
      state,
      options.map(([v]) => v).filter((v) => v !== ''),
    );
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

/**
 * The other teams of the scope switch: a menu of checkboxes, the primary team left out, at most
 * `MAX_LANES - 1` ticked. Apply saves the selection and refreshes once.
 */
function lanePicker(store: Store): { el: HTMLElement; update(state: AppState, teams: string[]): void } {
  const menu = h('details', { class: 'ws-menu lanes-menu' });
  const summary = h('summary', { title: 'Other teams, one Roadmap lane each' });
  const list = h('div', { class: 'lanes-list' });
  const note = h('p', { class: 'lanes-note' });
  const apply = button('Apply', () => void save(), 'primary');
  const clear = button('Clear', () => {
    for (const b of boxes()) b.checked = false;
    limit();
  });
  menu.append(
    summary,
    h(
      'div',
      { class: 'ws-menu-body lanes-body' },
      h('p', { class: 'lanes-head' }, `Other teams, one Roadmap lane each (up to ${MAX_LANES - 1})`),
      list,
      note,
      h('div', { class: 'ws-menu-tools' }, apply, clear),
    ),
  );
  let shown = '';
  const boxes = (): HTMLInputElement[] => [...list.querySelectorAll<HTMLInputElement>('input[type=checkbox]')];
  const picked = (): string[] =>
    boxes()
      .filter((b) => b.checked)
      .map((b) => b.value);

  function limit(): void {
    const full = picked().length >= MAX_LANES - 1;
    for (const b of boxes()) b.disabled = !b.checked && full;
    note.textContent = full ? `${MAX_LANES} teams at most, the primary one included.` : '';
  }

  async function save(): Promise<void> {
    const ok = await store.switchLanes(picked());
    if (ok !== false) menu.open = false;
  }

  return {
    el: menu,
    update(state: AppState, teams: string[]): void {
      const project = activeProject(state.snapshot?.settings);
      const saved = project?.lane_teams ?? [];
      const primary = (project?.team ?? '').toLowerCase();
      // The saved lanes first (in their order), then the other teams; never the primary team.
      const names = [...saved, ...teams.filter((t) => !saved.some((s) => s.toLowerCase() === t.toLowerCase()))].filter(
        (t) => t.toLowerCase() !== primary,
      );
      menu.hidden = !project || names.length === 0;
      summary.textContent = saved.length ? `+${plural(saved.length, 'team')}` : 'Lanes';
      summary.setAttribute('aria-label', saved.length ? `Lane teams: ${saved.join(', ')}` : 'Lane teams: none');
      apply.disabled = state.busy;
      const key = JSON.stringify([project?.id, names, saved]);
      if (key === shown) return;
      shown = key;
      list.replaceChildren(
        ...names.map((t) => {
          const box = h('input', { type: 'checkbox', value: t });
          box.checked = saved.includes(t);
          box.addEventListener('change', limit);
          return h('label', { class: 'ws-check' }, box, t);
        }),
      );
      limit();
    },
  };
}
