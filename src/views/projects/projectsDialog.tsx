import { render } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { AppError } from '../../api/generated/AppError';
import type { ProjectEntry } from '../../api/generated/ProjectEntry';
import type { ProjectInfo } from '../../api/generated/ProjectInfo';
import type { Settings } from '../../api/generated/Settings';
import type { TeamInfo } from '../../api/generated/TeamInfo';
import {
  profileUse,
  profileUseText,
  projectRows,
  teamOptions,
  planTracking,
  untrackedProjects,
  type TrackingPlan,
  type ProjectPick,
  type ProjectRow,
} from '../../domain/projects';
import type { AppState, Store } from '../../state/store';
import { h } from '../shared/dom';
import { Banner, Button } from '../shared/preact';

export interface ProjectsOptions {
  /** After a save that changed the active project (its cache is shown, not fetched yet). */
  onActiveChanged?: () => void;
  /** After every successful save (the tracked projects or their scopes may have changed). */
  onSaved?: () => void;
}

/** A project's team list: loading, loaded, or the failure. */
type Teams = 'loading' | TeamInfo[] | AppError;

const pickOf = (picks: ReadonlyMap<string, ProjectPick>, r: ProjectRow): ProjectPick =>
  picks.get(r.id) ?? { tracked: r.entry !== null, team: r.entry?.team ?? '' };

/** What identifies a control across renders: its label, else its text. */
const controlKey = (el: Element): string | null => el.getAttribute('aria-label') ?? el.textContent;

/** The team picker of a row: the whole project first, then the teams by name (`teamOptions`). */
function TeamCell({
  r,
  p,
  list,
  onPick,
  onRetry,
}: {
  r: ProjectRow;
  p: ProjectPick;
  list: Teams | undefined;
  onPick: (team: string) => void;
  onRetry: () => void;
}) {
  const options = teamOptions(Array.isArray(list) ? list : [], p.team);
  return (
    <td>
      <select
        aria-label={`Scope of ${r.name}`}
        disabled={!p.tracked}
        // The full name, should the column cut it.
        title={options.find(([v]) => v === p.team)?.[1] ?? ''}
        value={p.team}
        onChange={(e) => onPick(e.currentTarget.value)}
      >
        {options.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
      </select>
      {list === 'loading' && <span class="hint">Loading teams…</span>}
      {list && list !== 'loading' && !Array.isArray(list) && (
        <>
          <span class="hint warn">{`Teams could not be loaded: ${list.message}`}</span>
          <Button label={`Retry loading the teams of ${r.name}`} onClick={onRetry}>
            Retry
          </Button>
        </>
      )}
    </td>
  );
}

function ProjectsView({ store, opts, dlg }: { store: Store; opts: ProjectsOptions; dlg: HTMLDialogElement }) {
  const [state, setState] = useState<AppState>(store.get());
  const [server, setServer] = useState<ProjectInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  /** Why the project list could not be loaded, shown in the dialog only. */
  const [loadError, setLoadError] = useState<AppError | null>(null);
  /** Read and written by `loadTeams` at once (a load already running is not started again). */
  const teams = useRef(new Map<string, Teams>()).current;
  const [picks, setPicks] = useState<ReadonlyMap<string, ProjectPick>>(new Map());
  /** The picks as last set, read when the project list arrives. */
  const latestPicks = useRef(picks);
  /** Saving would untrack projects: ask first. */
  const [confirming, setConfirming] = useState(false);
  const [, setTick] = useState(0);

  const body = useRef<HTMLDivElement>(null);
  const saveBtn = useRef<HTMLButtonElement>(null);
  /** The focused control's key when a change was asked for (null: the focus was not in the dialog). */
  const focusKey = useRef<string | null | undefined>(undefined);
  /** The project list just arrived: the focus goes back into the dialog if it left. */
  const listArrived = useRef(false);

  /** Asks for a render after `change`, noting the focused control so the focus can be kept. */
  function update(change: () => void = () => {}): void {
    const el = document.activeElement;
    if (focusKey.current === undefined)
      focusKey.current = el instanceof HTMLElement && body.current?.contains(el) ? controlKey(el) : null;
    change();
    setTick((n) => n + 1);
  }

  // Keeps the focus on the control with the same label (or text) if it was dropped and is still
  // there; else Save, else the first control. While confirming: Save.
  useLayoutEffect(() => {
    const root = body.current;
    const key = focusKey.current;
    focusKey.current = undefined;
    if (!root) return;
    if (confirming) saveBtn.current?.focus();
    else if (key !== null && key !== undefined && !root.contains(document.activeElement)) {
      const controls = [...root.querySelectorAll<HTMLElement>('button, input, select')];
      const same = controls.find((c) => controlKey(c) === key);
      (same ?? controls.find((c) => c.classList.contains('primary')) ?? controls[0])?.focus();
    }
    if (listArrived.current) {
      listArrived.current = false;
      // The focus left the dialog's controls while they were redrawn: back to the first one.
      if (!root.contains(document.activeElement)) root.querySelector<HTMLElement>('input, button')?.focus();
    }
  });

  /** Loads the team list of a project the server names, while the dialog is open: once, or again after a failure. */
  function loadTeams(r: ProjectRow): void {
    const guid = r.guid;
    const known = guid ? teams.get(guid) : undefined;
    if (!guid || !dlg.open || known === 'loading' || Array.isArray(known)) return;
    teams.set(guid, 'loading');
    void store.listTeams(guid).then((t) => {
      teams.set(guid, t);
      if (dlg.open) update();
    });
  }

  function setPick(r: ProjectRow, pick: ProjectPick): void {
    const next = new Map(latestPicks.current);
    next.set(r.id, pick);
    latestPicks.current = next;
    setPicks(next);
  }

  useLayoutEffect(() => {
    const unsub = store.subscribe((st) => {
      if (dlg.open) update(() => setState(st));
    });
    setState(store.get());
    void store.listProjects().then((list) => {
      if (!dlg.open) return;
      const s = store.get().snapshot?.settings;
      const found = Array.isArray(list) ? list : null;
      update(() => {
        setServer(found);
        setLoadError(Array.isArray(list) ? null : list);
        setLoading(false);
        listArrived.current = true;
      });
      if (s) for (const r of projectRows(s, found)) if (pickOf(latestPicks.current, r).tracked) loadTeams(r);
    });
    return () => void unsub();
  }, []);

  const s: Settings | null = state.snapshot?.settings ?? null;
  const all = s ? projectRows(s, server) : [];
  const plan = s ? planTracking(s, all, picks) : null;
  const next = plan?.next ?? null;

  function save(): void {
    const settings = store.get().snapshot?.settings ?? null;
    if (!settings || store.get().busy) return;
    const p = planTracking(settings, projectRows(settings, server), picks);
    if (untrackedProjects(settings, p).length > 0 && !confirming) {
      update(() => setConfirming(true));
      return;
    }
    const shown = (e: ProjectEntry | undefined): string =>
      JSON.stringify(e && [e.id, e.team, e.process_template_id, e.profile_id]);
    const before = shown(settings.projects.find((e) => e.id === settings.active_project));
    const hadData = !!store.get().snapshot?.data;
    void store.saveSettings({ settings: p.next, token: '' }).then((ok) => {
      // Closed while saving: what follows is no longer asked for.
      if (!dlg.open) return;
      if (!ok) {
        update(() => setConfirming(false));
        return;
      }
      dlg.close();
      opts.onSaved?.();
      // The active entry changed (another project, its GUID, scope, process or pin), or the host
      // dropped its cache (e.g. a learnt process resolves another profile): fetch it again.
      const snap = store.get().snapshot;
      const after = shown(snap?.settings?.projects.find((e) => e.id === snap.settings?.active_project));
      if (after !== before || (hadData && !snap?.data)) opts.onActiveChanged?.();
    });
  }

  function row(r: ProjectRow, nextPlan: TrackingPlan['next']) {
    const p = pickOf(picks, r);
    // A provisional entry takes the server's GUID on save.
    const entry =
      nextPlan.projects.find((e) => e.id === r.id) ?? nextPlan.projects.find((e) => r.entry && e.id === r.guid);
    const active = s?.active_project === r.id && r.entry !== null;
    const uses = entry ? profileUseText(profileUse(state.snapshot, nextPlan, entry)) : '';
    return (
      <tr key={r.id}>
        <td class="c">
          <input
            type="checkbox"
            aria-label={`Track ${r.name}`}
            checked={p.tracked}
            onChange={(e) => {
              const tracked = e.currentTarget.checked;
              update(() => {
                setPick(r, { ...p, tracked });
                setConfirming(false);
                if (tracked) loadTeams(r);
              });
            }}
          />
        </td>
        <th scope="row">
          {r.name}
          {active && ' '}
          {active && <span class="chip badge">active</span>}
          {r.processName && <div class="hint">{r.processName}</div>}
          {server && !r.listed && <div class="hint warn">Not in the server list</div>}
        </th>
        <TeamCell
          r={r}
          p={p}
          list={r.guid ? teams.get(r.guid) : undefined}
          onPick={(team) =>
            update(() => {
              setPick(r, { ...pickOf(latestPicks.current, r), team });
              setConfirming(false);
            })
          }
          onRetry={() => loadTeams(r)}
        />
        <td class="profile-use">{uses}</td>
      </tr>
    );
  }

  const err = state.error ?? loadError;
  const dropped = s && plan ? untrackedProjects(s, plan) : [];
  const none = !next || next.projects.length === 0;
  let warning: string | null = null;
  if (confirming && dropped.length > 0) {
    const names = dropped.map((d) => d.name).join(', ');
    // The active project is untracked: say which one is shown instead.
    // Compared by entry: an active entry that only learnt its GUID stays the active one.
    const nextActive =
      s?.active_project && plan && !plan.keptIds.has(s.active_project)
        ? plan.next.projects.find((e) => e.id === plan.next.active_project)
        : undefined;
    const then = nextActive ? ` ${nextActive.name} becomes the active project.` : '';
    warning = `Untracking ${names} deletes ${dropped.length === 1 ? 'its' : 'their'} cached data and project settings (area path, WIQL filter, hidden types and states). Profiles are kept.${then}`;
  }

  return (
    <div class="form" ref={body}>
      <h2 id="projects-title">Projects</h2>
      <p class="hint">
        Tick the projects of the collection to track. Whole project shows all its work items; a team shows only its area
        paths and sprints. Each project uses the profile pinned on it, else the profile of its process, else the
        collection default.
      </p>
      {err && <Banner kind="error">{err.message}</Banner>}
      {loading && <p class="muted">Loading the projects of the collection…</p>}
      {s && next && (
        <table class="ptable projects-table">
          <colgroup>
            <col class="col-track" />
            <col />
            <col class="col-team" />
            <col />
          </colgroup>
          <thead>
            <tr>
              <th scope="col" class="c">
                Track
              </th>
              <th scope="col">Project</th>
              <th scope="col">Scope</th>
              <th scope="col">Profile</th>
            </tr>
          </thead>
          <tbody>{all.map((r) => row(r, next))}</tbody>
        </table>
      )}
      {none && <p class="hint warn">Track at least one project.</p>}
      {warning !== null && <Banner kind="warning">{warning}</Banner>}
      <div class="actions">
        {warning !== null ? (
          <Button key="back" onClick={() => update(() => setConfirming(false))}>
            Back
          </Button>
        ) : (
          <Button key="cancel" onClick={() => dlg.close()}>
            Cancel
          </Button>
        )}
        <button type="button" class="primary" ref={saveBtn} disabled={none || loading || state.busy} onClick={save}>
          {confirming ? `Untrack ${dropped.length === 1 ? 'it' : 'them'} and save` : 'Save'}
        </button>
      </div>
    </div>
  );
}

/**
 * Opens the Projects dialog (desktop): the projects of the collection, which ones are tracked,
 * the team of each, and the profile each uses. Untracking a project deletes its cache and its
 * overlay; profiles are kept.
 */
export function openProjects(store: Store, opts: ProjectsOptions = {}): void {
  const dlg = h('dialog', { class: 'dialog wide projects', 'aria-labelledby': 'projects-title' });
  dlg.addEventListener('close', () => {
    render(null, dlg);
    dlg.remove();
  });

  store.clearError();
  document.body.append(dlg);
  dlg.showModal();
  render(<ProjectsView store={store} opts={opts} dlg={dlg} />, dlg);
  dlg.querySelector<HTMLElement>('input, button')?.focus();
}
