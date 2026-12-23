import {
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
import type { ContentViewProps } from '../contract';
import '../../styles/attention.css';
import { EmptyState, NoMatch } from '../shared/ui';
import { ownColumns, REASONS } from './columns';
import { Grid } from './grid';
import { HeldUpTables } from './heldUp';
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
  STALE_AFTER,
  undatedNote,
} from './text';

const ALL_KEY = 'all';

const QUIET_KEY = 'quiet';
const HELD_KEY = 'heldUp';

interface FilterList {
  key: string;
  label: string;
  hint: string;
  rows: Row[];
  count?: number;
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

export function AttentionView({ ctx, actions, visible, selected, open }: ContentViewProps & { open?: string }) {
  const [staleDays, setStaleDays] = useState<number>(DEFAULT_STALE_DAYS);
  const [picked, setPicked] = useState<string>(open ?? ALL_KEY);
  const body = useRef<HTMLDivElement>(null);
  const attention = useMemo(() => buildAttention(ctx), [ctx]);
  const shown = useCallback(
    (id: number): boolean => !attention.held.cardIds.has(id) || visible(id),
    [attention, visible],
  );
  const { lists, quiet, hidden } = useMemo(() => {
    const isShown = (r: Row): boolean => shown(r.item.id);
    const held = [...attention.held.blocked, ...attention.held.open].filter((r) => shown(r.item.id));
    const all = atThreshold(attention.rows, staleDays);
    const rows = all.filter(isShown);
    const off = new Set<string>(attention.off.map((o) => o.key));
    const checks: FilterList[] = FILTERS.filter((f) => !off.has(f.key)).map((f) => ({
      ...f,
      rows: filterRows(rows, f.key),
    }));
    const isQuiet = (l: FilterList): boolean => MINOR.has(l.key as ReasonKey) && l.rows.length === 0;
    const quiet = checks.filter(isQuiet);
    const lists: FilterList[] = [
      { key: ALL_KEY, ...ALL, rows },
      { key: HELD_KEY, label: HELD.label, hint: HELD.hint, count: held.length, rows: [] },
      ...checks.filter((l) => !isQuiet(l)),
      ...(quiet.length > 0 ? [{ key: QUIET_KEY, label: quietLabel(quiet.length), hint: QUIET.hint, rows: [] }] : []),
      { key: 'next', ...NEXT, rows: attention.next.filter(isShown) },
      { key: 'nearlyDone', label: NEARLY.label, hint: NEARLY.hint, rows: attention.nearlyDone.filter(isShown) },
    ];
    return { lists, quiet, hidden: rows.length < all.length };
  }, [attention, staleDays, shown]);
  const list = lists.find((l) => l.key === picked) ?? lists[0];
  const key = list?.key ?? ALL_KEY;
  const own = useMemo(
    () =>
      key === ALL_KEY ? [REASONS] : ownColumns(key as ReasonKey, { ...attention, byId: ctx.byId, asOf: ctx.asOf }),
    [key, attention, ctx],
  );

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
      <div className="att-order">
        <Caption1>{list.hint}</Caption1>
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
            held={attention.held}
            shown={shown}
            profile={ctx.profile}
            selected={selected.id}
            actions={actions}
          />
        ) : list.rows.length > 0 ? (
          <Grid
            key={list.key}
            label={list.label}
            rows={list.rows}
            own={own}
            profile={ctx.profile}
            selected={selected.id}
            actions={actions}
          />
        ) : hidden ? (
          <NoMatch actions={actions} />
        ) : (
          <EmptyState text={EMPTY[list.key] ?? EMPTY.other} />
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
