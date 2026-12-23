import { Body1Strong } from '@fluentui/react-components';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import '../../styles/attention.css';
import '../../styles/blockers.css';
import { HeldUpTables } from '../attention/heldUp';
import type { ContentViewProps } from '../contract';
import { heldUp, summary } from './model';

export function BlockersView({ ctx, actions, visible, selected }: ContentViewProps) {
  const body = useRef<HTMLDivElement>(null);
  const held = useMemo(() => heldUp(ctx), [ctx]);
  const shown = useCallback((id: number): boolean => !held.cardIds.has(id) || visible(id), [held, visible]);

  // On `selected`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected.id === null) return;
    body.current
      ?.querySelector<HTMLElement>(`.att-row[data-id="${selected.id}"]`)
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [selected]);

  const count = (rows: ReadonlyArray<{ item: { id: number } }>): number => rows.filter((r) => shown(r.item.id)).length;
  return (
    <div className="blk-root">
      <Body1Strong as="p" className="blk-summary">
        {held.hasBlocked || held.hasDeps
          ? summary(
              held.blocked.filter((r) => shown(r.item.id)),
              count(held.open),
            )
          : ''}
      </Body1Strong>
      <div className="att-body" ref={body}>
        <HeldUpTables held={held} shown={shown} profile={ctx.profile} selected={selected.id} actions={actions} />
      </div>
    </div>
  );
}
