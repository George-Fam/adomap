import {
  Body1,
  Button,
  Caption1,
  DrawerBody,
  DrawerHeader,
  DrawerHeaderTitle,
  Link,
  OverlayDrawer,
  Subtitle2,
  Tooltip,
} from '@fluentui/react-components';
import { CheckmarkRegular, DismissRegular, OpenRegular } from '@fluentui/react-icons';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import '../../styles/panel.css';
import type { WorkItem } from '../../api/generated/WorkItem';
import { chain, isBlocked, isDone, isLate, isReady } from '../../domain/workspace';
import type { ViewActions, ViewContext } from '../contract';
import { hexColor } from '../shared/helpers';
import { eventDay, isoDay, waveLabel } from '../shared/format';
import { canForecast, paceContextOf } from '../shared/itemForecast';
import { forecastChart } from '../sprint/pace/forecast';
import type { PaceContext } from '../sprint/pace/types';
import type { ItemScope } from '../../domain/pace/forecast';
import { itemScope } from '../../domain/pace/itemForecast';
import { StateBadge } from '../shared/ui';

interface Props {
  ctx: ViewContext;
  item: WorkItem;
  actions: ViewActions;
}

function LinkList({
  title,
  ids,
  ctx,
  actions,
}: {
  title: string;
  ids: number[];
  ctx: ViewContext;
  actions: ViewActions;
}) {
  return (
    <section className="panel-links">
      <Subtitle2 as="h3" className="panel-h">
        {title}
      </Subtitle2>
      {ids.length === 0 ? (
        <Body1 as="p" className="panel-muted">
          None
        </Body1>
      ) : (
        <ul>
          {ids.map((other) => {
            const it = ctx.byId.get(other);
            return (
              <li key={other}>
                {it && isDone(it) && <CheckmarkRegular className="panel-done" aria-label="Done" />}
                <Link as="button" onClick={() => actions.select(other)}>
                  {`#${other}`}
                </Link>
                <span className="panel-link-title">{it ? ` ${it.title}` : ''}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/** Transition only: the item forecast chart, not converted to React yet, drawn by its `render`. */
function ForecastView({ ctx, item }: { ctx: PaceContext; item: ItemScope }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    const view = forecastChart(item).render?.(host, ctx);
    return () => {
      view?.destroy();
      host.replaceChildren();
    };
  }, [ctx, item]);
  return <div ref={ref} />;
}

/**
 * The "Forecast" section of an epic or feature: a button, since the chart needs the backlog history.
 * The history is shared with the Rollup and the Pace panel, so asking again is cheap. The chart is
 * drawn again when the data changes, destroyed with the panel's item.
 */
function ForecastSection({ item, ctx, actions }: Props) {
  const [shown, setShown] = useState(false);
  // Stable between renders: a new context or item draws the chart afresh.
  const pace = useMemo(() => ({ ctx: paceContextOf(ctx, actions), item: itemScope(item) }), [ctx, item, actions]);
  return (
    <section className="panel-forecast">
      <Subtitle2 as="h3" className="panel-h">
        Forecast
      </Subtitle2>
      <Body1 as="p" className="panel-muted" id="panel-forecast-help">
        When the story points under this item are likely done, from the pace of past sprints. Loads the backlog history.
      </Body1>
      {!shown && (
        <Button aria-describedby="panel-forecast-help" onClick={() => setShown(true)}>
          Show forecast
        </Button>
      )}
      {shown && (
        <div className="panel-forecast-body">
          <ForecastView ctx={pace.ctx} item={pace.item} />
        </div>
      )}
    </section>
  );
}

/** The item's fields, as label and value. */
function fieldsOf({ ctx, item, actions }: Props): [string, ReactNode][] {
  const id = item.id;
  const fields: [string, ReactNode][] = [];
  const row = (label: string, value: ReactNode): void => {
    fields.push([label, value]);
  };

  const typeDef = ctx.profile.types.find((t) => t.name === item.item_type);
  const hex = typeDef ? hexColor(typeDef.color) : null;
  row(
    'Type',
    <span className="panel-type">
      {hex && <span className="panel-swatch" style={{ '--swatch': hex } as CSSProperties} />}
      <span>{item.item_type}</span>
    </span>,
  );

  row('State', <StateBadge item={item} profile={ctx.profile} />);

  if (item.parent !== null) {
    const parentId = item.parent;
    const parent = ctx.byId.get(parentId);
    const isCard = ctx.model.groups.some((g) => g.cells.some((c) => c.some((w) => w.id === parentId)));
    const label = parent ? `${parent.title} (#${parentId})` : `#${parentId}`;
    if (isCard)
      row(
        'Parent',
        <Link as="button" className="panel-link" onClick={() => actions.select(parentId)}>
          {label}
        </Link>,
      );
    else row('Parent', label);
  } else {
    row('Parent', 'None');
  }

  const col = item.iteration === '' ? undefined : ctx.model.columns.find((c) => c.path === item.iteration);
  row('Iteration', col ? col.name : 'Unplanned');
  row('Assignee', item.assignee ?? 'Unassigned');
  if (ctx.profile.fields.points) row('Points', item.points !== null ? String(item.points) : 'Not estimated');
  if (ctx.profile.fields.priority) row('Priority', item.priority !== null ? String(item.priority) : 'None');

  if (item.blocked_reason) row('Blocked', item.blocked_reason);
  else if (isBlocked(item, ctx.profile)) row('Blocked', 'Yes (no reason given)');
  if (item.external_owner) row('External owner', item.external_owner);
  if (item.target) {
    const late = isLate(item, ctx.asOf);
    row(
      'Target',
      late ? <span className="panel-overdue">{`${isoDay(item.target)} (overdue)`}</span> : isoDay(item.target),
    );
  }
  if (item.changed) row('Changed', eventDay(item.changed));
  if (item.state_changed) row('State changed', eventDay(item.state_changed));
  if (item.closed) row('Closed', eventDay(item.closed));

  const waves = ctx.model.waves;
  if (waves) {
    const w = waves.get(id);
    const inCycle = ctx.model.cycles.some((c) => c.includes(id));
    row('Wave', waveLabel({ wave: inCycle ? null : (w ?? null), inCycle }));
  }
  if (item.tags.length > 0) row('Tags', item.tags.join(', '));

  const open = (ctx.links.before.get(id) ?? []).filter((p) => {
    const it = ctx.byId.get(p);
    return it && !isDone(it);
  }).length;
  row('Ready', isReady(id, ctx.links, ctx.byId) ? 'Yes' : `No: waiting on ${open} open predecessor(s)`);
  return fields;
}

function PanelBody({ ctx, item, actions }: Props) {
  const id = item.id;
  const fields = fieldsOf({ ctx, item, actions });
  const c = chain(id, ctx.links);
  return (
    <>
      <dl className="panel-fields">
        {fields.map(([label, value]) => [<dt key={`t:${label}`}>{label}</dt>, <dd key={`d:${label}`}>{value}</dd>])}
      </dl>
      <Button icon={<OpenRegular />} onClick={() => actions.openItem(id)}>
        Open in browser
      </Button>
      <LinkList title="Waits on" ids={ctx.links.before.get(id) ?? []} ctx={ctx} actions={actions} />
      <LinkList title="Blocks" ids={ctx.links.after.get(id) ?? []} ctx={ctx} actions={actions} />
      <Body1 as="p" className="panel-muted">
        {`Full chain: ${c.upstream.size} upstream, ${c.downstream.size} downstream.`}
      </Body1>
      {canForecast(ctx, item) && <ForecastSection item={item} ctx={ctx} actions={actions} />}
    </>
  );
}

/**
 * The detail panel of item `id`: an overlay drawer at the end of the window, closed for none or an
 * item not in `ctx`. Another item starts afresh (its Forecast section closed). Closing (Escape, the
 * backdrop, the close button) clears the selection; the focus goes back where it was when it opened.
 */
export function DetailPanel({ ctx, id, actions }: { ctx: ViewContext; id: number | null; actions: ViewActions }) {
  const item = id === null ? undefined : ctx.byId.get(id);
  const open = item !== undefined;
  // The last item stays drawn while the drawer slides out.
  const [last, setLast] = useState<{ item: WorkItem; ctx: ViewContext } | null>(null);
  if (item && (last?.item !== item || last.ctx !== ctx)) setLast({ item, ctx });
  const shown = item ? { item, ctx } : last;

  const back = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      const el = document.activeElement;
      back.current = el instanceof HTMLElement && el !== document.body ? el : null;
    } else if (!open && wasOpen.current) {
      const el = back.current;
      back.current = null;
      if (el?.isConnected) el.focus({ preventScroll: true });
    }
    wasOpen.current = open;
  }, [open]);

  // Another item from a link inside the drawer: the link is gone, the focus goes to the new title.
  const title = useRef<HTMLSpanElement>(null);
  const shownId = item?.id ?? null;
  const lastId = useRef<number | null>(null);
  useEffect(() => {
    if (shownId !== null && lastId.current !== null && shownId !== lastId.current) title.current?.focus();
    lastId.current = shownId;
  }, [shownId]);

  return (
    <OverlayDrawer
      open={open}
      position="end"
      className="panel-drawer"
      aria-label="Work item details"
      onOpenChange={(_, data) => {
        if (!data.open) actions.select(null);
      }}
    >
      {shown && (
        <>
          <DrawerHeader>
            <DrawerHeaderTitle
              action={
                <Button
                  appearance="subtle"
                  aria-label="Close details"
                  icon={<DismissRegular />}
                  onClick={() => actions.select(null)}
                />
              }
            >
              <span className="panel-title" tabIndex={-1} ref={title}>
                {shown.item.title}
              </span>
            </DrawerHeaderTitle>
            <Caption1>
              <Tooltip content="Open in browser" relationship="description">
                <Link as="button" onClick={() => actions.openItem(shown.item.id)}>
                  {`#${shown.item.id}`}
                </Link>
              </Tooltip>
            </Caption1>
          </DrawerHeader>
          <DrawerBody className="panel-body">
            <PanelBody key={shown.item.id} ctx={shown.ctx} item={shown.item} actions={actions} />
          </DrawerBody>
        </>
      )}
    </OverlayDrawer>
  );
}
