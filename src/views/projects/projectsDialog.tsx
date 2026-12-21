import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Dropdown,
  MessageBar,
  MessageBarBody,
  Option,
  Spinner,
  Table,
  TableBody,
  TableCell,
  TableCellLayout,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
} from '@fluentui/react-components';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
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
import type { Store } from '../../state/store';
import { useAppState } from '../app/hooks';
import { closesOn, openDialog } from '../settings/dialog';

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
  const label = options.find(([v]) => v === p.team)?.[1] ?? '';
  return (
    <TableCell>
      <div className="projects-scope">
        <Dropdown
          aria-label={`Scope of ${r.name}`}
          disabled={!p.tracked}
          // The full name, should the column cut it.
          title={label}
          value={label}
          selectedOptions={[p.team]}
          onOptionSelect={(_, d) => d.optionValue !== undefined && onPick(d.optionValue)}
        >
          {options.map(([v, l]) => (
            <Option key={v} value={v}>
              {l}
            </Option>
          ))}
        </Dropdown>
        {list === 'loading' && <Spinner size="extra-tiny" label="Loading teams…" />}
        {list && list !== 'loading' && !Array.isArray(list) && (
          <div className="settings-row">
            <Text size={200} className="projects-warn">{`Teams could not be loaded: ${list.message}`}</Text>
            <Button size="small" aria-label={`Retry loading the teams of ${r.name}`} onClick={onRetry}>
              Retry
            </Button>
          </div>
        )}
      </div>
    </TableCell>
  );
}

function ProjectsView({ store, opts, close, isOpen }: { store: Store; opts: ProjectsOptions } & DialogHandle) {
  const state = useAppState();
  const [server, setServer] = useState<ProjectInfo[] | null>(null);
  const [loading, setLoading] = useState(true);
  /** Why the project list could not be loaded, shown in the dialog only. */
  const [loadError, setLoadError] = useState<AppError | null>(null);
  const [teams, setTeams] = useState<ReadonlyMap<string, Teams>>(new Map());
  /** The team lists as last set, read by `loadTeams` at once (a load already running is not started again). */
  const latestTeams = useRef(teams);
  const [picks, setPicks] = useState<ReadonlyMap<string, ProjectPick>>(new Map());
  /** The picks as last set, read when the project list arrives. */
  const latestPicks = useRef(picks);
  /** Saving would untrack projects: ask first. */
  const [confirming, setConfirming] = useState(false);

  const saveBtn = useRef<HTMLButtonElement>(null);

  // While confirming: Save. A control that went away (Cancel and Back swap) leaves the focus
  // nowhere: Save then. A list open outside the surface (a Dropdown's) keeps it.
  useLayoutEffect(() => {
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (confirming || lost) saveBtn.current?.focus();
  }, [confirming]);

  const setTeam = useCallback((guid: string, t: Teams): void => {
    const next = new Map(latestTeams.current);
    next.set(guid, t);
    latestTeams.current = next;
    setTeams(next);
  }, []);

  /** Loads the team list of a project the server names, while the dialog is open: once, or again after a failure. */
  const loadTeams = useCallback(
    (r: ProjectRow): void => {
      const guid = r.guid;
      const known = guid ? latestTeams.current.get(guid) : undefined;
      if (!guid || !isOpen() || known === 'loading' || Array.isArray(known)) return;
      setTeam(guid, 'loading');
      void store.listTeams(guid).then((t) => {
        if (isOpen()) setTeam(guid, t);
      });
    },
    [store, isOpen, setTeam],
  );

  function setPick(r: ProjectRow, pick: ProjectPick): void {
    const next = new Map(latestPicks.current);
    next.set(r.id, pick);
    latestPicks.current = next;
    setPicks(next);
  }

  useEffect(() => {
    let live = true;
    void store.listProjects().then((list) => {
      if (!live || !isOpen()) return;
      const s = store.get().snapshot?.settings;
      const found = Array.isArray(list) ? list : null;
      setServer(found);
      setLoadError(Array.isArray(list) ? null : list);
      setLoading(false);
      if (s) for (const r of projectRows(s, found)) if (pickOf(latestPicks.current, r).tracked) loadTeams(r);
    });
    return () => {
      live = false;
    };
  }, [store, isOpen, loadTeams]);

  const s: Settings | null = state.snapshot?.settings ?? null;
  const all = s ? projectRows(s, server) : [];
  const plan = s ? planTracking(s, all, picks) : null;
  const next = plan?.next ?? null;

  function save(): void {
    const settings = store.get().snapshot?.settings ?? null;
    if (!settings || store.get().busy) return;
    const p = planTracking(settings, projectRows(settings, server), picks);
    if (untrackedProjects(settings, p).length > 0 && !confirming) {
      setConfirming(true);
      return;
    }
    const shown = (e: ProjectEntry | undefined): string =>
      JSON.stringify(e && [e.id, e.team, e.process_template_id, e.profile_id]);
    const before = shown(settings.projects.find((e) => e.id === settings.active_project));
    const hadData = !!store.get().snapshot?.data;
    void store.saveSettings({ settings: p.next, token: '' }).then((ok) => {
      // Closed while saving: what follows is no longer asked for.
      if (!isOpen()) return;
      if (!ok) {
        setConfirming(false);
        return;
      }
      close();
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
      <TableRow key={r.id}>
        <TableCell className="projects-track">
          <Checkbox
            aria-label={`Track ${r.name}`}
            checked={p.tracked}
            onChange={(_, d) => {
              const tracked = d.checked === true;
              setPick(r, { ...p, tracked });
              setConfirming(false);
              if (tracked) loadTeams(r);
            }}
          />
        </TableCell>
        <TableCell role="rowheader">
          <TableCellLayout
            description={
              <>
                {r.processName && <span>{r.processName}</span>}
                {server && !r.listed && <span className="projects-warn">Not in the server list</span>}
              </>
            }
          >
            {r.name}
            {active && (
              <>
                {' '}
                <Badge appearance="tint" size="small">
                  active
                </Badge>
              </>
            )}
          </TableCellLayout>
        </TableCell>
        <TeamCell
          r={r}
          p={p}
          list={r.guid ? teams.get(r.guid) : undefined}
          onPick={(team) => {
            setPick(r, { ...pickOf(latestPicks.current, r), team });
            setConfirming(false);
          }}
          onRetry={() => loadTeams(r)}
        />
        <TableCell className="projects-profile">{uses}</TableCell>
      </TableRow>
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
    <DialogBody>
      <DialogTitle>Projects</DialogTitle>
      <DialogContent className="settings-form">
        <Text>
          Tick the projects of the collection to track. Whole project shows all its work items; a team shows only its
          area paths and sprints. Each project uses the profile pinned on it, else the profile of its process, else the
          collection default.
        </Text>
        {err && (
          <MessageBar intent="error">
            <MessageBarBody>{err.message}</MessageBarBody>
          </MessageBar>
        )}
        {loading && <Spinner size="tiny" labelPosition="after" label="Loading the projects of the collection…" />}
        {s && next && (
          <Table size="small" className="projects-table" aria-label="Projects of the collection">
            <TableHeader>
              <TableRow>
                <TableHeaderCell className="projects-track">Track</TableHeaderCell>
                <TableHeaderCell>Project</TableHeaderCell>
                <TableHeaderCell className="projects-team">Scope</TableHeaderCell>
                <TableHeaderCell>Profile</TableHeaderCell>
              </TableRow>
            </TableHeader>
            <TableBody>{all.map((r) => row(r, next))}</TableBody>
          </Table>
        )}
        {none && (
          <MessageBar intent="warning">
            <MessageBarBody>Track at least one project.</MessageBarBody>
          </MessageBar>
        )}
        {warning !== null && (
          <MessageBar intent="warning">
            <MessageBarBody>{warning}</MessageBarBody>
          </MessageBar>
        )}
      </DialogContent>
      <DialogActions>
        {warning !== null ? (
          <Button key="back" onClick={() => setConfirming(false)}>
            Back
          </Button>
        ) : (
          <Button key="cancel" onClick={close}>
            Cancel
          </Button>
        )}
        <Button
          appearance="primary"
          ref={saveBtn}
          disabled={none || loading}
          disabledFocusable={state.busy}
          onClick={save}
        >
          {confirming ? `Untrack ${dropped.length === 1 ? 'it' : 'them'} and save` : 'Save'}
        </Button>
      </DialogActions>
    </DialogBody>
  );
}

interface DialogHandle {
  close: () => void;
  /** False once closed: the steps after an await stop there. */
  isOpen: () => boolean;
}

function ProjectsDialog({ store, opts, onClose }: { store: Store; opts: ProjectsOptions; onClose: () => void }) {
  const open = useRef(true);
  const [handle] = useState<DialogHandle>(() => ({
    isOpen: () => open.current,
    close: () => {
      open.current = false;
      onClose();
    },
  }));
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d) && handle.close()}>
      <DialogSurface className="projects-dialog">
        <ProjectsView store={store} opts={opts} {...handle} />
      </DialogSurface>
    </Dialog>
  );
}

/**
 * Opens the Projects dialog (desktop): the projects of the collection, which ones are tracked,
 * the team of each, and the profile each uses. Untracking a project deletes its cache and its
 * overlay; profiles are kept.
 */
export function openProjects(store: Store, opts: ProjectsOptions = {}): void {
  store.clearError();
  openDialog('projects', (close) => <ProjectsDialog store={store} opts={opts} onClose={close} />);
}
