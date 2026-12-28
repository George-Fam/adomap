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

const RETRY_MS = 60_000;

const NO_LISTS: ReadonlyMap<string, Teams> = new Map();

type Teams = TeamInfo[] | 'failed';

interface Lists {
  conn: string;
  byId: ReadonlyMap<string, Teams>;
}

export interface ScopeHandle {
  forgetTeams?: () => void;
}

export function ScopeSwitch({
  store,
  state,
  lanes,
  ref,
}: {
  store: Store;
  state: AppState;
  lanes: boolean;
  ref?: Ref<ScopeHandle>;
}) {
  const conn = state.snapshot?.settings?.connection;
  const connKey = JSON.stringify([conn?.server_url, conn?.collection, state.signIns]);
  const [lists, setLists] = useState<Lists>(() => ({ conn: connKey, byId: new Map() }));
  if (lists.conn !== connKey) setLists({ conn: connKey, byId: new Map() });
  const byId = lists.conn === connKey ? lists.byId : NO_LISTS;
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
      <LanePicker store={store} state={state} teams={options.map(([v]) => v).filter((v) => v !== '')} offered={lanes} />
    </span>
  );
}

function LanePicker({
  store,
  state,
  teams,
  offered,
}: {
  store: Store;
  state: AppState;
  teams: string[];
  offered: boolean;
}) {
  const [open, setOpen] = useState(false);
  const project = activeProject(state.snapshot?.settings);
  const saved = project?.lane_teams ?? [];
  const primary = (project?.team ?? '').toLowerCase();
  const names = [...saved, ...teams.filter((t) => !saved.some((s) => s.toLowerCase() === t.toLowerCase()))].filter(
    (t) => t.toLowerCase() !== primary,
  );
  // Reset unsaved ticks to saved lanes whenever the project, team list, or saved lanes change.
  const key = JSON.stringify([project?.id, names, saved]);
  const fromSaved = (): string[] => names.filter((t) => saved.includes(t));
  const [ticks, setTicks] = useState(() => ({ key, picked: fromSaved() }));
  const picked = ticks.key === key ? ticks.picked : fromSaved();
  const setPicked = (next: string[]): void => setTicks({ key, picked: names.filter((t) => next.includes(t)) });
  const full = picked.length >= MAX_LANES - 1;

  async function save(): Promise<void> {
    const ok = await store.switchLanes(picked);
    if (ok !== false) setOpen(false);
  }

  // An open menu stays while Apply loads, so a failed load keeps the choice.
  if (!project || names.length === 0 || (!offered && !open)) return null;
  return (
    <Menu
      open={open}
      onOpenChange={(_, d) => {
        setOpen(d.open);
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
            {`Up to ${MAX_LANES} teams total, including the primary team.`}
          </Caption1>
        )}
      </MenuPopover>
    </Menu>
  );
}
