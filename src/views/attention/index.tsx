import { Caption1, Toolbar, ToolbarRadioButton, ToolbarRadioGroup } from '@fluentui/react-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { ContentViewProps } from '../contract';
import '../../styles/attention.css';
import { EmptyState, NoMatch } from '../shared/ui';
import { Grid, type Column } from './grid';
import { DEFAULT_STALE_DAYS } from './model';
import { atThreshold, buildAttention, filterRows, THRESHOLDS, type ReasonKey, type Row } from './rank';
import { ALL, EMPTY, FILTERS, NEXT, notChecked, STALE_AFTER, undatedNote, WHY } from './text';

const ALL_KEY = 'all';

const REASONS: ReadonlyArray<Column<Row>> = [
  {
    id: 'why',
    label: WHY,
    share: 9,
    cell: (r) => (
      <span className="att-reasons">
        {r.reasons.map((x) => (
          <span key={x.key} className={`att-reason is-${x.key}`}>
            {x.text}
          </span>
        ))}
      </span>
    ),
  },
];

export function AttentionView({ ctx, actions, visible, selected, open }: ContentViewProps & { open?: string }) {
  const [staleDays, setStaleDays] = useState<number>(DEFAULT_STALE_DAYS);
  const [picked, setPicked] = useState<string>(open ?? ALL_KEY);
  const body = useRef<HTMLDivElement>(null);
  const attention = useMemo(() => buildAttention(ctx), [ctx]);
  const { lists, hidden } = useMemo(() => {
    const isShown = (r: Row): boolean => !r.card || visible(r.item.id);
    const all = atThreshold(attention.rows, staleDays);
    const rows = all.filter(isShown);
    const off = new Set<string>(attention.off.map((o) => o.key));
    const lists = [
      { key: ALL_KEY, ...ALL, rows },
      ...FILTERS.filter((f) => !off.has(f.key)).map((f) => ({ ...f, rows: filterRows(rows, f.key as ReasonKey) })),
      { key: 'next', ...NEXT, rows: attention.next.filter(isShown) },
    ];
    return { lists, hidden: rows.length < all.length };
  }, [attention, staleDays, visible]);
  const list = lists.find((l) => l.key === picked) ?? lists[0];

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
              {`${l.label} ${l.rows.length}`}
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
        {list.rows.length > 0 ? (
          <Grid
            key={list.key}
            label={list.label}
            rows={list.rows}
            own={REASONS}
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
