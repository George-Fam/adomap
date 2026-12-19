import type { AppError } from '../../api/generated/AppError';
import type { ProjectInfo } from '../../api/generated/ProjectInfo';
import type { TeamInfo } from '../../api/generated/TeamInfo';
import {
  profileUse,
  profileUseText,
  projectRows,
  untrackedProjects,
  withTrackedProjects,
  type ProjectPick,
  type ProjectRow,
} from '../../domain/projects';
import type { Store } from '../../state/store';
import { banner, button, h, select } from '../shared/dom';

export interface ProjectsOptions {
  /** After a save that changed the active project (its cache is shown, not fetched yet). */
  onActiveChanged?: () => void;
}

/** A project's team list: loading, loaded, or the failure. */
type Teams = 'loading' | TeamInfo[] | AppError;

/**
 * Opens the Projects dialog (desktop): the projects of the collection, which ones are tracked,
 * the team of each, and the profile each uses. Untracking a project deletes its cache and its
 * overlay; profiles are kept.
 */
export function openProjects(store: Store, opts: ProjectsOptions = {}): void {
  let server: ProjectInfo[] | null = null;
  let loading = true;
  /** Why the project list could not be loaded, shown in the dialog only. */
  let loadError: AppError | null = null;
  const teams = new Map<string, Teams>();
  const picks = new Map<string, ProjectPick>();
  /** Saving would untrack projects: ask first. */
  let confirming = false;

  const dlg = h('dialog', { class: 'dialog wide projects', 'aria-labelledby': 'projects-title' });
  const body = h('div', { class: 'form' });
  dlg.append(body);

  const settings = () => store.get().snapshot?.settings ?? null;
  const rows = (): ProjectRow[] => {
    const s = settings();
    return s ? projectRows(s, server) : [];
  };
  const pickOf = (r: ProjectRow): ProjectPick =>
    picks.get(r.id) ?? { tracked: r.entry !== null, team: r.entry?.team ?? '' };

  /** Loads the team list of a project the server names, while the dialog is open: once, or again after a failure. */
  function loadTeams(r: ProjectRow): void {
    const known = r.guid ? teams.get(r.guid) : undefined;
    if (!r.guid || !dlg.open || known === 'loading' || Array.isArray(known)) return;
    teams.set(r.guid, 'loading');
    void store.listTeams(r.guid).then((t) => {
      teams.set(r.guid, t);
      if (dlg.open) render();
    });
  }

  /** The team picker of a row: the default team first, then the others by name. */
  function teamPicker(r: ProjectRow, p: ProjectPick): HTMLElement {
    const list = r.guid ? teams.get(r.guid) : undefined;
    const known = Array.isArray(list) ? list : [];
    const def = known.find((t) => t.is_default);
    const opts: Array<[string, string]> = [['', def ? `Default team (${def.name})` : 'Default team']];
    for (const t of [...known].sort((a, b) => a.name.localeCompare(b.name)))
      if (!t.is_default) opts.push([t.name, t.name]);
    // The default team saved by name is the default option, not a second one.
    const team = def && p.team === def.name ? '' : p.team;
    // A saved team the list does not name (or not yet) stays selectable.
    if (team && !opts.some(([v]) => v === team)) opts.push([team, team]);
    const pick = select(opts, team);
    pick.setAttribute('aria-label', `Team of ${r.name}`);
    pick.disabled = !p.tracked;
    // The full name, should the column cut it.
    pick.title = pick.selectedOptions[0]?.text ?? '';
    pick.addEventListener('change', () => {
      picks.set(r.id, { ...pickOf(r), team: pick.value });
      confirming = false;
      render();
    });
    const cell = h('td', {}, pick);
    if (list === 'loading') cell.append(h('span', { class: 'hint' }, 'Loading teams…'));
    else if (list && !Array.isArray(list)) {
      const retry = button('Retry', () => loadTeams(r));
      retry.setAttribute('aria-label', `Retry loading the teams of ${r.name}`);
      cell.append(h('span', { class: 'hint warn' }, `Teams could not be loaded: ${list.message}`), retry);
    }
    return cell;
  }

  function row(r: ProjectRow, next: ReturnType<typeof withTrackedProjects>): HTMLElement {
    const p = pickOf(r);
    const track = h('input', { type: 'checkbox', 'aria-label': `Track ${r.name}` });
    track.checked = p.tracked;
    track.addEventListener('change', () => {
      picks.set(r.id, { ...p, tracked: track.checked });
      confirming = false;
      if (track.checked) loadTeams(r);
      render();
    });
    // A provisional entry takes the server's GUID on save.
    const entry = next.projects.find((e) => e.id === r.id) ?? next.projects.find((e) => r.entry && e.id === r.guid);
    const active = settings()?.active_project === r.id && r.entry !== null;
    const name = h('th', { scope: 'row' }, r.name);
    if (active) name.append(' ', h('span', { class: 'badge' }, 'active'));
    if (r.processName) name.append(h('div', { class: 'hint' }, r.processName));
    if (server && !r.listed) name.append(h('div', { class: 'hint warn' }, 'Not in the server list'));
    const uses = entry ? profileUseText(profileUse(store.get().snapshot, next, entry)) : '';
    return h('tr', {}, h('td', { class: 'c' }, track), name, teamPicker(r, p), h('td', { class: 'profile-use' }, uses));
  }

  function save(): void {
    const s = settings();
    if (!s || store.get().busy) return;
    const next = withTrackedProjects(s, rows(), picks);
    const dropped = untrackedProjects(s, next);
    if (dropped.length > 0 && !confirming) {
      confirming = true;
      render();
      return;
    }
    const before = s.active_project;
    void store.saveSettings({ settings: next, token: '' }).then((ok) => {
      if (!ok) {
        confirming = false;
        render();
        return;
      }
      dlg.close();
      if (store.get().snapshot?.settings?.active_project !== before) opts.onActiveChanged?.();
    });
  }

  /** Re-renders, keeping the focus on the control with the same label (or text) if it is still there. */
  function render(): void {
    const el = document.activeElement;
    const key =
      el instanceof HTMLElement && body.contains(el) ? (el.getAttribute('aria-label') ?? el.textContent) : null;
    draw();
    if (confirming || key === null) return;
    const controls = [...body.querySelectorAll<HTMLElement>('button, input, select')];
    const same = controls.find((c) => (c.getAttribute('aria-label') ?? c.textContent) === key);
    // The control is gone (e.g. "Back"): Save, else the first control.
    (same ?? controls.find((c) => c.classList.contains('primary')) ?? controls[0])?.focus();
  }

  function draw(): void {
    const s = settings();
    const all = rows();
    const next = s ? withTrackedProjects(s, all, picks) : null;
    const kids: Array<Node | null> = [h('h2', { id: 'projects-title' }, 'Projects')];
    kids.push(
      h(
        'p',
        { class: 'hint' },
        'Tick the projects of the collection to track. The team decides which backlog levels detection reads. Each project uses the profile pinned on it, else the profile of its process, else the collection default.',
      ),
    );
    const err = store.get().error ?? loadError;
    if (err) kids.push(banner('error', err.message));
    if (loading) kids.push(h('p', { class: 'muted' }, 'Loading the projects of the collection…'));
    if (s && next) {
      kids.push(
        h(
          'table',
          { class: 'ptable projects-table' },
          h('colgroup', {}, h('col', { class: 'col-track' }), h('col'), h('col', { class: 'col-team' }), h('col')),
          h(
            'thead',
            {},
            h(
              'tr',
              {},
              h('th', { scope: 'col', class: 'c' }, 'Track'),
              h('th', { scope: 'col' }, 'Project'),
              h('th', { scope: 'col' }, 'Team'),
              h('th', { scope: 'col' }, 'Profile'),
            ),
          ),
          h('tbody', {}, ...all.map((r) => row(r, next))),
        ),
      );
    }
    const dropped = s && next ? untrackedProjects(s, next) : [];
    const none = !next || next.projects.length === 0;
    if (none) kids.push(h('p', { class: 'hint warn' }, 'Track at least one project.'));
    const saveBtn = button(
      confirming ? `Untrack ${dropped.length === 1 ? 'it' : 'them'} and save` : 'Save',
      save,
      'primary',
    );
    saveBtn.disabled = none || loading || store.get().busy;
    const actions = h('div', { class: 'actions' });
    if (confirming && dropped.length > 0) {
      const names = dropped.map((d) => d.name).join(', ');
      // The active project is untracked: say which one is shown instead.
      const nextActive =
        s && next && next.active_project !== s.active_project
          ? next.projects.find((e) => e.id === next.active_project)
          : undefined;
      const then = nextActive ? ` ${nextActive.name} becomes the active project.` : '';
      kids.push(
        banner(
          'warning',
          `Untracking ${names} deletes ${dropped.length === 1 ? 'its' : 'their'} cached data and project settings (area path, WIQL filter, hidden types and states). Profiles are kept.${then}`,
        ),
      );
      actions.append(
        button('Back', () => {
          confirming = false;
          render();
        }),
      );
    } else actions.append(button('Cancel', () => dlg.close()));
    actions.append(saveBtn);
    kids.push(actions);
    body.replaceChildren(...kids.filter((k): k is Node => k !== null));
    if (confirming) saveBtn.focus();
  }

  const unsub = store.subscribe(() => {
    if (dlg.open) render();
  });
  dlg.addEventListener('close', () => {
    unsub();
    dlg.remove();
  });

  store.clearError();
  document.body.append(dlg);
  render();
  dlg.showModal();
  (body.querySelector('input, button') as HTMLElement | null)?.focus();

  void store.listProjects().then((list) => {
    if (!dlg.open) return;
    server = Array.isArray(list) ? list : null;
    loadError = Array.isArray(list) ? null : list;
    loading = false;
    for (const r of rows()) if (pickOf(r).tracked) loadTeams(r);
    render();
    // The focus left the dialog's controls while they were redrawn: back to the first one.
    if (!body.contains(document.activeElement)) (body.querySelector('input, button') as HTMLElement | null)?.focus();
  });
}
