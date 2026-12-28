import {
  Button,
  Caption1,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Toolbar,
  ToolbarRadioButton,
  ToolbarRadioGroup,
} from '@fluentui/react-components';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { teamSprints } from '../../domain/currentSprint';
import type { Snooze } from '../../state/projectPrefs';
import type { HeldUp } from '../blockers/model';
import type { AttentionViewState, ContentViewProps } from '../contract';
import '../../styles/attention.css';
import { EmptyState, NoMatch, TeamNote } from '../shared/ui';
import { ownColumns, REASONS, snoozedColumns } from './columns';
import { Grid, type ActionColumn, type Column } from './grid';
import { HeldUpTables, shownHeld } from './heldUp';
import {
  activeSnoozes,
  bySoonestBack,
  changeOption,
  sprintOption,
  useToday,
  weeksOption,
  withSnooze,
  type Snoozes,
} from './snooze';
import { BringBack, SnoozeMenu } from './snoozeMenu';
import { DEFAULT_STALE_DAYS } from './model';
import { atThreshold, buildAttention, filterRows, THRESHOLDS, type ReasonKey, type Row } from './rank';
import {
  ALL,
  EMPTY,
  FILTERS,
  HELD,
  MINOR,
  NEARLY,
  NEXT,
  notChecked,
  QUIET,
  quietLabel,
  SNOOZE,
  SNOOZED,
  STALE_AFTER,
  undatedNote,
} from './text';

const ALL_KEY = 'all';

const QUIET_KEY = 'quiet';
const HELD_KEY = 'heldUp';
const SNOOZED_KEY = 'snoozed';
const NO_ACTION = new Set([SNOOZED_KEY, 'next', 'nearlyDone']);
const NO_SNOOZES: Snoozes = {};

interface FilterList {
  key: string;
  label: string;
  hint: string;
  rows: Row[];
  count?: number;
  asleep?: number;
}

function Quiet({ lists }: { lists: readonly FilterList[] }) {
  return (
    <Table size="small" aria-label={QUIET.hint} className="att-quiet">
      <TableHeader>
        <TableRow>
          <TableHeaderCell>{QUIET.check}</TableHeaderCell>
          <TableHeaderCell>{QUIET.looksFor}</TableHeaderCell>
        </TableRow>
      </TableHeader>
      <TableBody>
        {lists.map((l) => (
          <TableRow key={l.key}>
            <TableCell>{l.label}</TableCell>
            <TableCell className="att-muted">{l.hint}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

type Props = ContentViewProps & { team: string | null; open?: string; memory?: AttentionViewState };

export function AttentionView({ ctx, actions, visible, selected, team, open, memory }: Props) {
  const [staleDays, setStaleDays] = useState<number>(DEFAULT_STALE_DAYS);
  const [picked, setPicked] = useState<string>(open ?? ALL_KEY);
  const [snoozes, setSnoozes] = useState<Snoozes>(memory?.snoozes ?? NO_SNOOZES);
  const body = useRef<HTMLDivElement>(null);
  const filters = useRef<HTMLDivElement>(null);
  const attention = useMemo(() => buildAttention(ctx, undefined, ctx.asOf), [ctx]);
  const now = useToday();
  const snoozed = useMemo(() => activeSnoozes(snoozes, ctx.byId, now), [snoozes, ctx, now]);
  const held = useMemo(() => shownHeld(attention.held, (id) => !snoozed.has(id)), [attention, snoozed]);
  const shown = useCallback(
    (id: number): boolean => !attention.held.cardIds.has(id) || visible(id),
    [attention, visible],
  );
  const { lists, quiet, hidden } = useMemo(() => {
    const isAwake = (r: Row): boolean => !snoozed.has(r.item.id);
    const isShown = (r: { item: { id: number } }): boolean => shown(r.item.id);
    const found = atThreshold(attention.rows, staleDays);
    const all = found.filter(isAwake);
    const rows = all.filter(isShown);
    const slept = found.filter((r) => !isAwake(r) && isShown(r));
    const apart = (list: readonly Row[]): Pick<FilterList, 'rows' | 'asleep'> => {
      const here = list.filter(isShown);
      const awake = here.filter(isAwake);
      return { rows: awake, asleep: here.length - awake.length };
    };
    const count = (h: HeldUp): number => [...h.blocked, ...h.open].filter(isShown).length;
    const known = new Map(found.map((r) => [r.item.id, r]));
    const asleep = [...snoozed]
      .sort(([, a], [, b]) => bySoonestBack(a, b))
      .flatMap(([id]) => {
        const item = ctx.byId.get(id);
        return item && ctx.isOwn(item) ? [known.get(id) ?? attention.rowOf(item)] : [];
      });
    const off = new Set<string>(attention.off.map((o) => o.key));
    const checks: FilterList[] = FILTERS.filter((f) => !off.has(f.key)).map((f) => ({
      ...f,
      rows: filterRows(rows, f.key),
      asleep: filterRows(slept, f.key).length,
    }));
    const isQuiet = (l: FilterList): boolean => MINOR.has(l.key as ReasonKey) && l.rows.length === 0 && !l.asleep;
    const quiet = checks.filter(isQuiet);
    const lists: FilterList[] = [
      { key: ALL_KEY, ...ALL, rows, asleep: slept.length },
      {
        key: HELD_KEY,
        label: HELD.label,
        hint: HELD.hint,
        count: count(held),
        asleep: count(attention.held) - count(held),
        rows: [],
      },
      ...checks.filter((l) => !isQuiet(l)),
      ...(quiet.length > 0 ? [{ key: QUIET_KEY, label: quietLabel(quiet.length), hint: QUIET.hint, rows: [] }] : []),
      { key: 'next', ...NEXT, ...apart(attention.next) },
      { key: 'nearlyDone', label: NEARLY.label, hint: NEARLY.hint, ...apart(attention.nearlyDone) },
      { key: SNOOZED_KEY, ...SNOOZED, rows: asleep.filter(isShown) },
    ];
    return { lists, quiet, hidden: rows.length < all.length };
  }, [attention, held, snoozed, ctx, staleDays, shown]);
  const list = lists.find((l) => l.key === picked) ?? lists[0];
  const key = list?.key ?? ALL_KEY;

  const focusNext = useRef<string | null>(null);
  const { remember } = actions;
  const setSnooze = useCallback(
    (id: number, snooze: Snooze | null): void => {
      const row = body.current?.querySelector(`.att-row[data-id="${id}"]`);
      const near = row?.nextElementSibling ?? row?.previousElementSibling;
      focusNext.current = near?.getAttribute('data-id') ?? '';
      const next = withSnooze(snoozes, id, snooze, ctx.byId, now);
      setSnoozes(next);
      remember?.({ snoozes: next });
    },
    [snoozes, ctx, now, remember],
  );
  // Snoozing or bringing back removes the focused row, so move focus to an adjacent row or the active filter.
  useEffect(() => {
    const id = focusNext.current;
    if (id === null) return;
    focusNext.current = null;
    const row = id === '' ? null : body.current?.querySelector<HTMLElement>(`.att-row[data-id="${id}"]`);
    (row ?? filters.current?.querySelector<HTMLElement>('[aria-checked="true"]'))?.focus();
  }, [snoozes]);

  const own = useMemo(() => {
    if (key === ALL_KEY) return [REASONS];
    if (key === SNOOZED_KEY) {
      const back: Column<Row> = {
        id: 'bringBack',
        label: '',
        share: 2.2,
        cell: (r) => <BringBack item={r.item} onPick={setSnooze} />,
      };
      return [...snoozedColumns(snoozed, now), back];
    }
    return ownColumns(key as ReasonKey, { ...attention, byId: ctx.byId, asOf: ctx.asOf });
  }, [key, attention, ctx, snoozed, setSnooze, now]);
  const action = useMemo<ActionColumn>(() => {
    const sprintsOf = teamSprints(ctx);
    const weeks = weeksOption(now);
    return {
      id: 'snooze',
      label: SNOOZE.action,
      cell: (r) => (
        <SnoozeMenu
          item={r.item}
          options={[sprintOption(sprintsOf(r.item.id), now), changeOption(r.item), weeks]}
          onPick={setSnooze}
          now={now}
        />
      ),
    };
  }, [ctx, now, setSnooze]);

  // On `selected`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected.id === null) return;
    body.current
      ?.querySelector<HTMLElement>(`.att-row[data-id="${selected.id}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected]);

  if (!list) return null;
  return (
    <div className="att">
      <Toolbar
        ref={filters}
        className="att-filters"
        size="small"
        aria-label="Attention filters"
        checkedValues={{ filter: [list.key] }}
        onCheckedValueChange={(_, d) => setPicked(d.checkedItems[0] ?? ALL_KEY)}
      >
        <ToolbarRadioGroup className="att-chips">
          {lists.map((l) => (
            <ToolbarRadioButton key={l.key} name="filter" value={l.key} appearance="subtle" className="att-chip">
              {l.key === QUIET_KEY ? l.label : `${l.label} ${l.count ?? l.rows.length}`}
            </ToolbarRadioButton>
          ))}
        </ToolbarRadioGroup>
      </Toolbar>
      <TeamNote team={team} />
      <div className="att-order">
        <Caption1>{list.hint}</Caption1>
        {!!list.asleep && (
          <Button size="small" appearance="transparent" onClick={() => setPicked(SNOOZED_KEY)}>
            {SNOOZE.here(list.asleep)}
          </Button>
        )}
        {list.key === 'stale' && (
          <Toolbar
            size="small"
            aria-label={STALE_AFTER}
            checkedValues={{ stale: [String(staleDays)] }}
            onCheckedValueChange={(_, d) => setStaleDays(Number(d.checkedItems[0] ?? DEFAULT_STALE_DAYS))}
          >
            <ToolbarRadioGroup>
              {THRESHOLDS.map((d) => (
                <ToolbarRadioButton key={d} name="stale" value={String(d)} appearance="subtle">
                  {`${d} d`}
                </ToolbarRadioButton>
              ))}
            </ToolbarRadioGroup>
          </Toolbar>
        )}
      </div>
      <div className="att-body" key={list.key} ref={body}>
        {key === QUIET_KEY ? (
          <Quiet lists={quiet} />
        ) : key === HELD_KEY ? (
          <HeldUpTables
            held={held}
            before={attention.held}
            action={action}
            shown={shown}
            profile={ctx.profile}
            selected={selected.id}
            actions={actions}
            asOf={ctx.asOf}
          />
        ) : list.rows.length > 0 ? (
          <Grid
            key={list.key}
            label={list.label}
            rows={list.rows}
            own={own}
            action={NO_ACTION.has(key) ? undefined : action}
            profile={ctx.profile}
            selected={selected.id}
            actions={actions}
          />
        ) : hidden ? (
          <NoMatch actions={actions} />
        ) : (
          <EmptyState text={list.asleep ? EMPTY.asleep : (EMPTY[list.key] ?? EMPTY.other)} />
        )}
        {list.key === 'late' && attention.undated > 0 && (
          <Caption1 as="p" className="att-note">
            {undatedNote(attention.undated)}
          </Caption1>
        )}
      </div>
      {attention.off.length > 0 && (
        <Caption1 as="p" className="att-foot">
          {notChecked(attention.off)}
        </Caption1>
      )}
    </div>
  );
}
