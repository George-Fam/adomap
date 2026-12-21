import type { ComponentChildren } from 'preact';
import { render } from 'preact';
import { useMemo, useState } from 'preact/hooks';
import '../../styles/panel.css';
import type { WorkItem } from '../../api/generated/WorkItem';
import { chain, isBlocked, isDone, isLate, isReady } from '../../domain/workspace';
import type { ViewActions, ViewContext } from '../contract';
import { hexColor } from '../shared/helpers';
import { eventDay, isoDay, waveLabel } from '../shared/format';
import { canForecast, paceContextOf } from '../shared/itemForecast';
import { ForecastChart } from '../sprint/pace/forecast';
import { itemScope } from '../../domain/pace/itemForecast';
import { StateChip } from '../shared/preact';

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
    <section class="panel-links">
      <h3>{title}</h3>
      {ids.length === 0 ? (
        <p class="panel-muted">None</p>
      ) : (
        <ul>
          {ids.map((other) => {
            const it = ctx.byId.get(other);
            return (
              <li key={other}>
                {it && isDone(it) && <span class="panel-done">✓ </span>}
                <button type="button" class="panel-link" onClick={() => actions.select(other)}>
                  {`#${other}`}
                </button>
                <span class="panel-link-title">{it ? ` ${it.title}` : ''}</span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

/**
 * The "Forecast" section of an epic or feature: a button, since the chart needs the backlog history.
 * The history is shared with the Rollup and the Pace panel, so asking again is cheap. The chart is
 * drawn again when the data changes, destroyed with the panel's item.
 */
function ForecastSection({ item, ctx, actions }: Props) {
  const [shown, setShown] = useState(false);
  // Stable between renders: a new context or item draws the chart afresh.
  const pace = useMemo(() => ({ ctx: paceContextOf(ctx, actions), item: itemScope(item) }), [ctx, item]);
  return (
    <section class="panel-forecast">
      <h3>Forecast</h3>
      <p class="panel-muted" id="panel-forecast-help">
        When the story points under this item are likely done, from the pace of past sprints. Loads the backlog history.
      </p>
      {!shown && (
        <button type="button" class="panel-open" aria-describedby="panel-forecast-help" onClick={() => setShown(true)}>
          Show forecast
        </button>
      )}
      <div class="panel-forecast-body">{shown && <ForecastChart ctx={pace.ctx} item={pace.item} />}</div>
    </section>
  );
}

function Panel({ ctx, item, actions }: Props) {
  const id = item.id;
  const fields: [string, ComponentChildren][] = [];
  const row = (label: string, value: ComponentChildren): void => {
    fields.push([label, value]);
  };

  const typeDef = ctx.profile.types.find((t) => t.name === item.item_type);
  const hex = typeDef ? hexColor(typeDef.color) : null;
  row(
    'Type',
    <span class="panel-type">
      {hex && <span class="panel-swatch" style={{ '--swatch': hex }} />}
      <span>{item.item_type}</span>
    </span>,
  );

  row('State', <StateChip item={item} profile={ctx.profile} base="panel-state" />);

  if (item.parent !== null) {
    const parentId = item.parent;
    const parent = ctx.byId.get(parentId);
    const isCard = ctx.model.groups.some((g) => g.cells.some((c) => c.some((w) => w.id === parentId)));
    const label = parent ? `${parent.title} (#${parentId})` : `#${parentId}`;
    if (isCard)
      row(
        'Parent',
        <button type="button" class="panel-link" onClick={() => actions.select(parentId)}>
          {label}
        </button>,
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
    row('Target', late ? <span class="panel-overdue">{`${isoDay(item.target)} (overdue)`}</span> : isoDay(item.target));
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

  const c = chain(id, ctx.links);
  return (
    <>
      <div class="panel-head">
        <button type="button" class="panel-id" title="Open in browser" onClick={() => actions.openItem(id)}>
          {`#${id}`}
        </button>
        <button type="button" class="panel-close" aria-label="Close details" onClick={() => actions.select(null)}>
          ×
        </button>
      </div>
      <h2 class="panel-title">{item.title}</h2>
      <dl class="panel-fields">
        {fields.map(([label, value]) => [<dt key={`t:${label}`}>{label}</dt>, <dd key={`d:${label}`}>{value}</dd>])}
      </dl>
      <button type="button" class="panel-open" onClick={() => actions.openItem(id)}>
        Open in browser
      </button>
      <LinkList title="Waits on" ids={ctx.links.before.get(id) ?? []} ctx={ctx} actions={actions} />
      <LinkList title="Blocks" ids={ctx.links.after.get(id) ?? []} ctx={ctx} actions={actions} />
      <p class="panel-muted">{`Full chain: ${c.upstream.size} upstream, ${c.downstream.size} downstream.`}</p>
      {canForecast(ctx, item) && <ForecastSection item={item} ctx={ctx} actions={actions} />}
    </>
  );
}

/**
 * The detail panel of item `id` (hidden for none). Drawn again in place on each call; another item
 * starts afresh (its Forecast section closed).
 */
export function renderPanel(container: HTMLElement, ctx: ViewContext, id: number | null, actions: ViewActions): void {
  const item: WorkItem | undefined = id === null ? undefined : ctx.byId.get(id);
  if (id === null || !item) {
    render(null, container);
    container.hidden = true;
    return;
  }
  container.hidden = false;
  container.classList.add('panel');
  container.setAttribute('aria-label', 'Work item details');
  render(<Panel key={id} ctx={ctx} item={item} actions={actions} />, container);
}
