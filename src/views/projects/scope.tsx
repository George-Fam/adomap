import {
  Caption1,
  Menu,
  MenuButton,
  MenuDivider,
  MenuGroup,
  MenuGroupHeader,
  MenuItem,
  MenuItemCheckbox,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Tooltip,
} from '@fluentui/react-components';
import { PeopleTeamRegular } from '@fluentui/react-icons';
import { useEffect, useImperativeHandle, useState, type Ref } from 'react';
import type { TeamInfo } from '../../api/generated/TeamInfo';
import { teamOptions } from '../../domain/projects';
import { activeProject, isProvisional } from '../../domain/settings';
import { MAX_LANES } from '../../domain/teams';
import type { AppState, Store } from '../../state/store';
import { plural } from '../shared/format';
import { PendingSelect } from './switcher';

/** A failed team list is asked again this long after the failure. */
const RETRY_MS = 60_000;

const NO_LISTS: ReadonlyMap<string, Teams> = new Map();

/** A project's team list once answered: loaded, or failed (asked again later). */
type Teams = TeamInfo[] | 'failed';

/** The team lists answered, by project id, for one connection (server and collection). */
interface Lists {
  conn: string;
  byId: ReadonlyMap<string, Teams>;
}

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
export function ScopeSwitch({ store, state, ref }: { store: Store; state: AppState; ref?: Ref<ScopeHandle> }) {
  const conn = state.snapshot?.settings?.connection;
  /** The connection the team lists are read from: other server or collection, other lists. */
  const connKey = JSON.stringify([conn?.server_url, conn?.collection]);
  const [lists, setLists] = useState<Lists>(() => ({ conn: connKey, byId: new Map() }));
  if (lists.conn !== connKey) setLists({ conn: connKey, byId: new Map() });
  const byId = lists.conn === connKey ? lists.byId : NO_LISTS;
  /** Bumped to read the lists again after the Projects dialog saved. */
  const [round, setRound] = useState(0);
  useImperativeHandle(
    ref,
    () => ({
      forgetTeams: () => {
        setLists((cur) => ({ conn: cur.conn, byId: new Map() }));
        setRound((n) => n + 1);
      },
    }),
    [],
  );

  const project = activeProject(state.snapshot?.settings);
  // A project whose GUID is unknown has no team list yet.
  const id = project && !isProvisional(project.id) ? project.id : null;
  const list = id ? byId.get(id) : undefined;
  const answered = list !== undefined;
  const failed = list === 'failed';

  // One list read at a time, for this project on this connection. Its answer is dropped once the
  // project, the connection or the round changed.
  useEffect(() => {
    if (!id || answered) return;
    let alive = true;
    void store.listTeams(id).then((t) => {
      if (!alive) return;
      setLists((cur) =>
        cur.conn === connKey
          ? { conn: connKey, byId: new Map(cur.byId).set(id, Array.isArray(t) ? t : 'failed') }
          : cur,
      );
    });
    return () => {
      alive = false;
    };
  }, [store, id, connKey, answered, round]);

  // A failed list is asked again a minute later; the timer goes with the project or the connection.
  useEffect(() => {
    if (!id || !failed) return;
    const retry = setTimeout(() => {
      setLists((cur) => {
        const next = new Map(cur.byId);
        next.delete(id);
        return { conn: cur.conn, byId: next };
      });
    }, RETRY_MS);
    return () => clearTimeout(retry);
  }, [id, connKey, failed]);

  const current = (): string => activeProject(store.get().snapshot?.settings)?.team ?? '';
  // Until the list is known (or after it failed): the whole project and the saved team.
  const options = project ? teamOptions(Array.isArray(list) ? list : [], project.team) : [];

  if (!project) return null;
  return (
    <span className="switcher scope">
      <PendingSelect
        label="Scope"
        busy={state.busy}
        options={options}
        current={current}
        apply={(team) => store.switchTeam(team)}
        search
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
  const [open, setOpen] = useState(false);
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
    if (ok !== false) setOpen(false);
  }

  if (!project || names.length === 0) return null;
  return (
    <Menu
      open={open}
      onOpenChange={(_, d) => {
        setOpen(d.open);
        // Closed without Apply: the ticks go back to the saved lanes.
        if (!d.open) setTicks({ key, picked: fromSaved() });
      }}
      checkedValues={{ lanes: picked }}
      onCheckedValueChange={(_, d) => setPicked(d.checkedItems)}
    >
      <MenuTrigger disableButtonEnhancement>
        <Tooltip content="Other teams, one Roadmap lane each" relationship="description">
          <MenuButton
            className="lanes-menu"
            icon={<PeopleTeamRegular />}
            aria-label={saved.length ? `Lane teams: ${saved.join(', ')}` : 'Lane teams: none'}
          >
            {saved.length ? `+${plural(saved.length, 'team')}` : 'Lanes'}
          </MenuButton>
        </Tooltip>
      </MenuTrigger>
      <MenuPopover className="lanes-body">
        <MenuList>
          <MenuGroup>
            <MenuGroupHeader>{`Other teams, one Roadmap lane each (up to ${MAX_LANES - 1})`}</MenuGroupHeader>
            <div className="lanes-list">
              {names.map((t) => (
                <MenuItemCheckbox key={t} name="lanes" value={t} disabled={!picked.includes(t) && full}>
                  {t}
                </MenuItemCheckbox>
              ))}
            </div>
          </MenuGroup>
          <MenuDivider />
          <MenuItem persistOnClick disabled={state.busy} onClick={() => void save()}>
            Apply
          </MenuItem>
          <MenuItem persistOnClick onClick={() => setPicked([])}>
            Clear
          </MenuItem>
        </MenuList>
        {full && (
          <Caption1 as="p" className="lanes-note" role="status">
            {`${MAX_LANES} teams at most, the primary one included.`}
          </Caption1>
        )}
      </MenuPopover>
    </Menu>
  );
}
