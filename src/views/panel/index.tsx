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
import { CheckmarkRegular, DismissRegular, OpenRegular, TargetRegular, WarningRegular } from '@fluentui/react-icons';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import '../../styles/panel.css';
import type { WorkItem } from '../../api/generated/WorkItem';
import { formatNumber } from '../../domain/pace/stats';
import type { ItemsSpan } from '../../domain/cardSpan';
import { anyItem } from '../../domain/linkItems';
import { chain, heldText, isBlocked, isDone, isReady, waitsOn, type Links, type Wait } from '../../domain/workspace';
import type { ViewActions, ViewContext } from '../contract';
import { hexColor } from '../shared/helpers';
import { shortEventDay, plural, waveLabel } from '../shared/format';
import { canForecast, paceContextOf } from '../shared/itemForecast';
import { ForecastView } from '../sprint/pace/forecast';
import { AVERAGE_METHOD_LABEL, SIMULATION_METHOD_LABEL } from '../../domain/pace/forecast';
import { itemScope } from '../../domain/pace/itemForecast';
import { linkText, targetText } from '../shared/dueText';
import { StateBadge } from '../shared/ui';
import { KIND_LABEL } from '../roadmap/facts';
import { itemsPlannedFinder } from './itemsPlanned';
import { isRisk, type LinkDates } from '../../domain/due';
import { isCardOf, linkDetails, ownLinks, type LinkDetail, type LinkDetails } from './linkDetails';

interface Props {
  ctx: ViewContext;
  item: WorkItem;
  actions: ViewActions;
}

const THROUGH = { through: 'through', and: 'and', here: 'in this card', more: (n: number) => `and ${n} more` };

const RISK = { heading: 'Dependency risk', more: (n: number) => `and ${plural(n, 'more risk')}` };

function DetailLines({
  detail,
  listed,
  open,
  ctx,
  actions,
}: {
  detail: LinkDetail;
  listed: number;
  open: number;
  ctx: ViewContext;
  actions: ViewActions;
}) {
  const whose = ({ pred }: LinkDates): string =>
    pred === listed ? 'Its own' : pred === open ? "This item's" : `#${pred}'s`;
  const name = (id: number): ReactNode => (
    <>
      <Link as="button" onClick={() => actions.select(id)}>
        {`#${id}`}
      </Link>
      {` ${anyItem(ctx, id)?.title ?? ''}`}
    </>
  );
  const { through, more, conflict, dates, moreRisks } = detail;
  // One warning per link: a planning conflict already names it, and the dates below say by how much.
  const heading = conflict ? KIND_LABEL[conflict] : dates.some(isRisk) ? RISK.heading : null;
  return (
    <>
      {through.map(({ there, here }) => (
        <Caption1 as="p" key={`${there}>${here}`} className="panel-through">
          {`${THROUGH.through} `}
          {there !== null && name(there)}
          {there !== null && here !== null && ` ${THROUGH.and} `}
          {here !== null && name(here)}
          {here !== null && ` ${THROUGH.here}`}
        </Caption1>
      ))}
      {more > 0 && (
        <Caption1 as="p" className="panel-through">
          {THROUGH.more(more)}
        </Caption1>
      )}
      {heading && (
        <Caption1 as="p" className={`panel-conflict${conflict === 'unplanned' ? ' is-soft' : ''}`}>
          <WarningRegular aria-hidden="true" />
          <span>
            {conflict && <span className="sr-only">Planning conflict: </span>}
            {heading}
          </span>
        </Caption1>
      )}
      {dates.map((d) => (
        <Caption1 as="p" key={`${d.pred}>${d.succ}`} className="panel-through">
          {linkText(d, whose(d), ctx.asOf)}
        </Caption1>
      ))}
      {moreRisks > 0 && (
        <Caption1 as="p" className="panel-through">
          {RISK.more(moreRisks)}
        </Caption1>
      )}
    </>
  );
}

function LinkList({
  title,
  open,
  ids,
  openIds = [],
  waits = [],
  details,
  ctx,
  actions,
}: {
  title: string;
  open: number;
  ids: number[];
  openIds?: number[];
  waits?: Wait[];
  details: LinkDetails['before'];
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
            const it = anyItem(ctx, other);
            const detail = details.get(other);
            return (
              <li key={other}>
                {it && isDone(it) && <CheckmarkRegular className="panel-done" aria-label="Done" />}
                <Link as="button" onClick={() => actions.select(other)}>
                  {`#${other}`}
                </Link>
                <span className="panel-link-title">{it ? ` ${it.title}` : ''}</span>
                {!openIds.includes(other) && (
                  <Caption1 as="p" className="panel-satisfied">
                    Satisfied: no longer blocks
                  </Caption1>
                )}
                {waits.map(
                  (w) =>
                    w.inDone === other && (
                      <Caption1 as="p" key={w.id} className="panel-held">
                        <Link as="button" onClick={() => actions.select(w.id)}>
                          {`#${w.id}`}
                        </Link>
                        {' still open'}
                      </Caption1>
                    ),
                )}
                {detail && <DetailLines detail={detail} listed={other} open={open} ctx={ctx} actions={actions} />}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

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
        Estimated completion for the points under this item from a {SIMULATION_METHOD_LABEL} over past sprints. Separate
        from the {AVERAGE_METHOD_LABEL} in Rollup. Loads backlog history.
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

interface ItemLinks {
  links: Links;
  waits: Wait[];
}

function linksFor(ctx: ViewContext, id: number): ItemLinks {
  if (isCardOf(ctx, id)) return { links: ctx.links, waits: waitsOn(ctx.model).get(id) ?? [] };
  const links = ownLinks(ctx);
  return { links, waits: (links.open.before.get(id) ?? []).map((w) => ({ id: w, inDone: null })) };
}

function fieldsOf({
  ctx,
  item,
  actions,
  planned,
  links,
  waits,
}: Props & ItemLinks & { planned: ItemsSpan | null }): [string, ReactNode][] {
  const id = item.id;
  const linkOnly = ctx.linkItems.has(id);
  const isCard = isCardOf(ctx, id);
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

  row('State', <StateBadge item={item} profile={ctx.profile} className="panel-state" />);

  if (item.parent !== null) {
    const parentId = item.parent;
    const parent = anyItem(ctx, parentId);
    const parentIsCard = isCardOf(ctx, parentId);
    const label = parent ? `${parent.title} (#${parentId})` : `#${parentId}`;
    if (parentIsCard)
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
  if (planned)
    row(
      'Items planned',
      planned.first === planned.last ? planned.first.name : `${planned.first.name} to ${planned.last.name}`,
    );
  row('Assignee', item.assignee ?? 'Unassigned');
  if (ctx.profile.fields.points && !linkOnly)
    row('Points', item.points !== null ? formatNumber(item.points) : 'Not estimated');
  if (ctx.profile.fields.priority) row('Priority', item.priority !== null ? String(item.priority) : 'None');

  if (item.blocked_reason) row('Blocked', item.blocked_reason);
  else if (isBlocked(item, ctx.profile)) row('Blocked', 'Yes (no reason given)');
  if (item.external_owner) row('External owner', item.external_owner);
  const target = targetText(item, ctx.sprints, ctx.asOf);
  if (target)
    row(
      'Target',
      <>
        <span className={target.late ? 'panel-overdue' : target.day.why ? 'panel-unknown' : undefined}>
          {target.text}
        </span>
        <Caption1 as="p" className="panel-source">
          {target.source}
        </Caption1>
      </>,
    );
  if (item.changed) row('Changed', shortEventDay(item.changed, ctx.asOf));
  if (item.state_changed) row('State changed', shortEventDay(item.state_changed, ctx.asOf));
  if (item.closed) row('Closed', shortEventDay(item.closed, ctx.asOf));

  const waves = ctx.model.waves;
  // A group header is no card: it has no wave and no card-level links, so Wave and Ready are left out.
  if (waves && isCard) {
    const w = waves.get(id);
    const inCycle = ctx.model.cycles.some((c) => c.includes(id));
    row('Wave', waveLabel({ wave: inCycle ? null : (w ?? null), inCycle }));
  }
  if (item.tags.length > 0) row('Tags', item.tags.join(', '));

  const open = waits.filter((w) => w.inDone === null).length;
  const why = [open > 0 ? plural(open, 'open item') : null, heldText(waits)].filter((w) => w !== null);
  if (isCard || linkOnly) row('Ready', isReady(id, links) ? 'Yes' : `No: waiting on ${why.join(' and on ')}`);
  return fields;
}

function PanelBody({
  ctx,
  item,
  actions,
  planned,
  onFocus,
}: Props & { planned: ItemsSpan | null; onFocus?: (id: number) => void }) {
  const id = item.id;
  const { links, waits } = useMemo(() => linksFor(ctx, id), [ctx, id]);
  const details = useMemo(() => linkDetails(ctx, id), [ctx, id]);
  const fields = fieldsOf({ ctx, item, actions, planned, links, waits });
  const c = chain(id, links);
  return (
    <>
      <dl className="panel-fields">
        {fields.map(([label, value]) => [<dt key={`t:${label}`}>{label}</dt>, <dd key={`d:${label}`}>{value}</dd>])}
      </dl>
      <div className="panel-actions">
        <Button icon={<OpenRegular />} onClick={() => actions.openItem(id)}>
          Open in browser
        </Button>
        {onFocus && (
          <Button icon={<TargetRegular />} onClick={() => onFocus(id)}>
            Focus on this chain
          </Button>
        )}
      </div>
      <LinkList
        title="Waits on"
        open={id}
        ids={links.before.get(id) ?? []}
        openIds={links.open.before.get(id)}
        waits={waits}
        details={details.before}
        ctx={ctx}
        actions={actions}
      />
      <LinkList
        title="Blocks"
        open={id}
        ids={links.after.get(id) ?? []}
        openIds={links.open.after.get(id)}
        details={details.after}
        ctx={ctx}
        actions={actions}
      />
      <Body1 as="p" className="panel-muted">
        {`Whole chain: ${plural(c.upstream.size, 'item')} before this one, ${c.downstream.size} after it.`}
      </Body1>
      {canForecast(ctx, item) && <ForecastSection item={item} ctx={ctx} actions={actions} />}
    </>
  );
}

export function DetailPanel({
  ctx,
  id,
  actions,
  onFocus,
}: {
  ctx: ViewContext;
  id: number | null;
  actions: ViewActions;
  onFocus?: (id: number) => void;
}) {
  const item = id === null ? undefined : anyItem(ctx, id);
  const open = item !== undefined;
  // The last item stays drawn while the drawer slides out.
  const [last, setLast] = useState<{ item: WorkItem; ctx: ViewContext } | null>(null);
  if (item && (last?.item !== item || last.ctx !== ctx)) setLast({ item, ctx });
  const shown = item ? { item, ctx } : last;

  // Build the span index once per context so switching items in the drawer does not rebuild it.
  const shownCtx = shown?.ctx;
  const shownItem = shown?.item;
  const finder = useMemo(() => (shownCtx ? itemsPlannedFinder(shownCtx) : null), [shownCtx]);
  const planned = useMemo(() => (shownItem && finder ? finder(shownItem) : null), [finder, shownItem]);

  const back = useRef<HTMLElement | null>(null);
  const wasOpen = useRef(false);
  useLayoutEffect(() => {
    if (open && !wasOpen.current) {
      const el = document.activeElement;
      back.current = el instanceof HTMLElement && el !== document.body ? el : null;
    } else if (!open && wasOpen.current) {
      const el = back.current;
      back.current = null;
      // Whoever closed the panel may have moved the focus on already, for example to the card of a chain in Waves.
      const at = document.activeElement;
      const lost = at === null || at === document.body || at.closest('.panel-drawer') !== null;
      if (lost && el?.isConnected) el.focus({ preventScroll: true });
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
            <PanelBody
              key={shown.item.id}
              ctx={shown.ctx}
              item={shown.item}
              actions={actions}
              planned={planned}
              onFocus={onFocus}
            />
          </DrawerBody>
        </>
      )}
    </OverlayDrawer>
  );
}
