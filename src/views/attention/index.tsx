import { Button, Caption1, Toolbar, ToolbarRadioButton, ToolbarRadioGroup } from '@fluentui/react-components';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { teamSprints } from '../../domain/currentSprint';
import type { Snooze } from '../../state/projectPrefs';
import { heldCount, type HeldUp } from '../blockers/model';
import type { AttentionViewState, ContentViewProps } from '../contract';
import '../../styles/attention.css';
import { Illustration } from '../shared/illustration';
import { EmptyState, NoMatch, TeamNote } from '../shared/ui';
import { SCROLL_BOX } from '../shared/virtualRows';
import { ownColumns, REASONS, snoozedColumns } from './columns';
import { FilterBar } from './filterBar';
import { Grid, OrderNote, type ActionColumn, type Column, type Sort } from './grid';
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
  NEARLY,
  NEXT,
  notChecked,
  SNOOZE,
  SNOOZED,
  STALE_AFTER,
  undatedNote,
  type FilterText,
} from './text';

const ALL_KEY = 'all';

const HELD_KEY = 'heldUp';
const SNOOZED_KEY = 'snoozed';
const NO_ACTION = new Set([SNOOZED_KEY, 'next', 'nearlyDone']);
const NO_SNOOZES: Snoozes = {};

interface FilterList extends FilterText {
  key: string;
  rows: Row[];
  count?: number;
  asleep?: number;
}

type Props = ContentViewProps & { team: string | null; open?: string; memory?: AttentionViewState };

export function AttentionView({ ctx, actions, visible, selected, team, open, memory }: Props) {
  const [staleDays, setStaleDays] = useState<number>(DEFAULT_STALE_DAYS);
  const [picked, setPicked] = useState<string>(open ?? ALL_KEY);
  const [sort, setSort] = useState<Sort | null>(null);
  // The columns differ between filters, so each opens in its own order.
  const pick = (key: string): void => {
    setPicked(key);
    setSort(null);
  };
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
  const { lists, hidden } = useMemo(() => {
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
    const count = (h: HeldUp): number => heldCount(shownHeld(h, shown)).count;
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
    const lists: FilterList[] = [
      { key: ALL_KEY, ...ALL, rows, asleep: slept.length },
      {
        key: HELD_KEY,
        label: HELD.label,
        hint: HELD.hint,
        // Each of its tables names its own order.
        order: '',
        count: count(held),
        asleep: count(attention.held) - count(held),
        rows: [],
      },
      ...checks,
      { key: 'next', ...NEXT, ...apart(attention.next) },
      {
        key: 'nearlyDone',
        label: NEARLY.label,
        hint: NEARLY.hint,
        order: NEARLY.order,
        ...apart(attention.nearlyDone),
      },
      { key: SNOOZED_KEY, ...SNOOZED, rows: asleep.filter(isShown) },
    ];
    return { lists, hidden: rows.length < all.length };
  }, [attention, held, snoozed, ctx, staleDays, shown]);
  const list = lists.find((l) => l.key === picked) ?? lists[0];
  const key = list?.key ?? ALL_KEY;

  const focusNext = useRef<{ id: string; grid: Element | null } | null>(null);
  const { remember } = actions;
  const setSnooze = useCallback(
    (id: number, snooze: Snooze | null): void => {
      const own = `.att-row[data-id="${id}"]`;
      // An item can be in both Held up tables: the open menu tells which row was used.
      const row = body.current?.querySelector(`${own}:has([aria-expanded="true"])`) ?? body.current?.querySelector(own);
      const near = row?.nextElementSibling ?? row?.previousElementSibling;
      focusNext.current = { id: near?.getAttribute('data-id') ?? '', grid: row?.closest('[role="grid"]') ?? null };
      const next = withSnooze(snoozes, id, snooze, ctx.byId, now);
      setSnoozes(next);
      remember?.({ snoozes: next });
    },
    [snoozes, ctx, now, remember],
  );
  // Snoozing or bringing back removes the focused row, so move focus to an adjacent row or the active filter.
  useEffect(() => {
    const next = focusNext.current;
    if (next === null) return;
    focusNext.current = null;
    const { id, grid } = next;
    const root = grid?.isConnected ? grid : body.current;
    const row = id === '' ? null : root?.querySelector<HTMLElement>(`.att-row[data-id="${id}"]`);
    (row ?? filters.current?.querySelector<HTMLElement>('.is-on'))?.focus();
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

  if (!list) return null;
  const calm = list.key === ALL_KEY && !list.asleep;
  return (
    <div className="att">
      <FilterBar
        ref={filters}
        filters={lists.map((l) => ({ ...l, count: l.count ?? l.rows.length, asleep: l.asleep ?? 0 }))}
        picked={key}
        onPick={pick}
      />
      <TeamNote team={team} />
      <div className="att-order">
        {list.hint && <Caption1>{list.hint}</Caption1>}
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
        {list.order !== '' && list.rows.length > 0 && (
          <OrderNote order={list.order} sort={sort} onReset={() => setSort(null)} />
        )}
        {!!list.asleep && (
          <Button size="small" appearance="transparent" onClick={() => pick(SNOOZED_KEY)}>
            {SNOOZE.here(list.asleep)}
          </Button>
        )}
      </div>
      <div className="att-body" key={list.key} ref={body} {...SCROLL_BOX}>
        <div>
          {key === HELD_KEY ? (
            <HeldUpTables
              held={held}
              before={attention.held}
              action={action}
              shown={shown}
              profile={ctx.profile}
              selected={selected}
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
              selected={selected}
              actions={actions}
              sort={sort}
              onSort={setSort}
            />
          ) : hidden ? (
            <NoMatch actions={actions} />
          ) : (
            <div className={calm ? 'art-stack' : undefined}>
              {calm && <Illustration name="stoat" />}
              <EmptyState text={list.asleep ? EMPTY.asleep : (EMPTY[list.key] ?? EMPTY.other)} />
            </div>
          )}
          {list.key === 'late' && attention.undated > 0 && (
            <Caption1 as="p" className="att-note">
              {undatedNote(attention.undated)}
            </Caption1>
          )}
        </div>
      </div>
      {attention.off.length > 0 && (
        <Caption1 as="p" className="att-foot">
          {notChecked(attention.off)}
        </Caption1>
      )}
    </div>
  );
}
