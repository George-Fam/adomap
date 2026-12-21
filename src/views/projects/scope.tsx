import { useEffect, useRef, useState } from 'preact/hooks';
import type { TeamInfo } from '../../api/generated/TeamInfo';
import { teamOptions } from '../../domain/projects';
import { activeProject, isProvisional } from '../../domain/settings';
import { MAX_LANES } from '../../domain/teams';
import type { AppState, Store } from '../../state/store';
import { plural } from '../shared/format';
import { PendingSelect } from './switcher';

/** A failed team list is asked again this long after the failure. */
const RETRY_MS = 60_000;

/** A project's team list: loading, loaded, or failed (asked again later). */
type Teams = 'loading' | TeamInfo[] | 'failed';

/** What the shell may ask of the scope switch. */
export interface ScopeHandle {
  /** Reads the team lists again (after the Projects dialog saved). */
  forgetTeams?: () => void;
}

/**
 * The scope switch of the toolbar: the active project's whole project or one of its
 * teams (`Store.switchTeam`: saved, in the web extension per user in this browser, then
 * refreshed), and the other teams fetched with it, one Roadmap lane each (`Store.switchLanes`,
 * #153: at most `MAX_LANES` teams in all). The team lists are loaded once per project
 * (`list_teams`). Until the list is known, or if it failed, it offers the whole project and the
 * saved teams; a failed list is asked again quietly a minute later.
 *
 * The team select is a `PendingSelect` (projects/switcher): while a pick runs, the picked value
 * stays shown and another pick is ignored; then the saved team is shown.
 */
export function ScopeSwitch({ store, state, handle }: { store: Store; state: AppState; handle: ScopeHandle }) {
  const teams = useRef(new Map<string, Teams>()).current;
  /** The connection the team lists were read from: other server or collection, other lists. */
  const connection = useRef('');
  const [, setTick] = useState(0);
  const redraw = (): void => setTick((n) => n + 1);
  /** Bumped to read the lists again: after the Projects dialog saved, or a minute after a failure. */
  const [round, setRound] = useState(0);
  handle.forgetTeams = () => {
    teams.clear();
    setRound((n) => n + 1);
  };

  const conn = state.snapshot?.settings?.connection;
  const connKey = JSON.stringify([conn?.server_url, conn?.collection]);
  if (connKey !== connection.current) {
    connection.current = connKey;
    teams.clear();
  }
  const project = activeProject(state.snapshot?.settings);
  // A project whose GUID is unknown has no team list yet.
  const id = project && !isProvisional(project.id) ? project.id : null;
  const list = id ? teams.get(id) : undefined;

  // One list read at a time, for this project on this connection. Its answer is dropped once the
  // project, the connection or the round changed; the retry timer goes with it.
  useEffect(() => {
    if (!id || teams.has(id)) return;
    teams.set(id, 'loading');
    let alive = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    void store.listTeams(id).then((t) => {
      if (!alive) return;
      teams.set(id, Array.isArray(t) ? t : 'failed');
      if (!Array.isArray(t))
        retry = setTimeout(() => {
          teams.delete(id);
          setRound((n) => n + 1);
        }, RETRY_MS);
      redraw();
    });
    return () => {
      alive = false;
      clearTimeout(retry);
      if (teams.get(id) === 'loading') teams.delete(id);
    };
  }, [id, connKey, round]);

  const current = (): string => activeProject(store.get().snapshot?.settings)?.team ?? '';
  // Until the list is known (or after it failed): the whole project and the saved team.
  const options = project ? teamOptions(Array.isArray(list) ? list : [], project.team) : [];

  return (
    <span class="switcher scope" hidden={!project}>
      <PendingSelect
        label="Scope"
        busy={state.busy}
        options={options}
        current={current}
        apply={(team) => store.switchTeam(team)}
      />
      <LanePicker store={store} state={state} teams={options.map(([v]) => v).filter((v) => v !== '')} />
    </span>
  );
}

/**
 * The other teams of the scope switch: a menu of checkboxes, the primary team left out, at most
 * `MAX_LANES - 1` ticked. Apply saves the selection and refreshes once.
 */
function LanePicker({ store, state, teams }: { store: Store; state: AppState; teams: string[] }) {
  const menu = useRef<HTMLDetailsElement>(null);
  const project = activeProject(state.snapshot?.settings);
  const saved = project?.lane_teams ?? [];
  const primary = (project?.team ?? '').toLowerCase();
  // The saved lanes first (in their order), then the other teams; never the primary team.
  const names = [...saved, ...teams.filter((t) => !saved.some((s) => s.toLowerCase() === t.toLowerCase()))].filter(
    (t) => t.toLowerCase() !== primary,
  );
  // The ticks start from the saved lanes whenever the project, the teams or the saved lanes change.
  const key = JSON.stringify([project?.id, names, saved]);
  const fromSaved = (): string[] => names.filter((t) => saved.includes(t));
  const [ticks, setTicks] = useState(() => ({ key, picked: fromSaved() }));
  const picked = ticks.key === key ? ticks.picked : fromSaved();
  // In the list's order, whatever the order of the clicks.
  const setPicked = (next: string[]): void => setTicks({ key, picked: names.filter((t) => next.includes(t)) });
  const full = picked.length >= MAX_LANES - 1;

  async function save(): Promise<void> {
    const ok = await store.switchLanes(picked);
    if (ok !== false && menu.current) menu.current.open = false;
  }

  return (
    <details class="ws-menu lanes-menu" ref={menu} hidden={!project || names.length === 0}>
      <summary
        title="Other teams, one Roadmap lane each"
        aria-label={saved.length ? `Lane teams: ${saved.join(', ')}` : 'Lane teams: none'}
      >
        {saved.length ? `+${plural(saved.length, 'team')}` : 'Lanes'}
      </summary>
      <div class="ws-menu-body lanes-body">
        <p class="lanes-head">{`Other teams, one Roadmap lane each (up to ${MAX_LANES - 1})`}</p>
        <div class="lanes-list">
          {names.map((t) => {
            const on = picked.includes(t);
            return (
              <label key={t} class="ws-check">
                <input
                  type="checkbox"
                  value={t}
                  checked={on}
                  disabled={!on && full}
                  onChange={(e) =>
                    setPicked(
                      (e.currentTarget as HTMLInputElement).checked ? [...picked, t] : picked.filter((p) => p !== t),
                    )
                  }
                />
                {t}
              </label>
            );
          })}
        </div>
        <p class="lanes-note">{full ? `${MAX_LANES} teams at most, the primary one included.` : null}</p>
        <div class="ws-menu-tools">
          <button type="button" class="primary" disabled={state.busy} onClick={() => void save()}>
            Apply
          </button>
          <button type="button" onClick={() => setPicked([])}>
            Clear
          </button>
        </div>
      </div>
    </details>
  );
}
