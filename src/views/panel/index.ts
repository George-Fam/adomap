import '../../styles/panel.css';
import type { WorkItem } from '../../api/generated/WorkItem';
import { chain, isBlocked, isDone, isLate, isReady } from '../../domain/workspace';
import type { ViewActions, ViewContext } from '../contract';
import { hexColor } from '../shared/helpers';
import { h } from '../shared/dom';
import { eventDay, isoDay, waveLabel } from '../shared/format';
import { canForecast, paceContextOf } from '../shared/itemForecast';
import { forecastChart } from '../sprint/pace/forecast';
import type { PaceChartView } from '../sprint/pace/types';
import { itemScope } from '../../domain/pace/itemForecast';

function button(cls: string, text: string, onClick: () => void): HTMLButtonElement {
  const b = h('button', { class: cls }, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function row(dl: HTMLElement, label: string, value: Node | string): void {
  const dd = h('dd');
  dd.append(value);
  dl.append(h('dt', {}, label), dd);
}

function linkList(title: string, ids: number[], ctx: ViewContext, actions: ViewActions): HTMLElement {
  const section = h('section', { class: 'panel-links' });
  section.append(h('h3', {}, title));
  if (ids.length === 0) {
    section.append(h('p', { class: 'panel-muted' }, 'None'));
    return section;
  }
  const ul = h('ul');
  for (const other of ids) {
    const it = ctx.byId.get(other);
    const li = h('li');
    if (it && isDone(it)) li.append(h('span', { class: 'panel-done' }, '✓ '));
    li.append(button('panel-link', `#${other}`, () => actions.select(other)));
    li.append(h('span', { class: 'panel-link-title' }, it ? ` ${it.title}` : ''));
    ul.append(li);
  }
  section.append(ul);
  return section;
}

/**
 * The "Forecast" section of an epic or feature: a button, since the chart needs the backlog history.
 * The history is shared with the Rollup and the Pace panel, so asking again is cheap.
 */
function forecastSection(item: WorkItem, ctx: ViewContext, actions: ViewActions): HTMLElement {
  const section = h('section', { class: 'panel-forecast' });
  const body = h('div', { class: 'panel-forecast-body' });
  const show = button('panel-open', 'Show forecast', () => {
    show.remove();
    forecast = forecastChart(itemScope(item)).render(body, paceContextOf(ctx, actions));
  });
  show.setAttribute('aria-describedby', 'panel-forecast-help');
  section.append(
    h('h3', {}, 'Forecast'),
    h(
      'p',
      { class: 'panel-muted', id: 'panel-forecast-help' },
      'When the story points under this item are likely done, from the pace of past sprints. Loads the backlog history.',
    ),
    show,
    body,
  );
  return section;
}

/** The forecast chart shown now, destroyed with the panel's next render. */
let forecast: PaceChartView | null = null;

export function renderPanel(container: HTMLElement, ctx: ViewContext, id: number | null, actions: ViewActions): void {
  forecast?.destroy();
  forecast = null;
  container.replaceChildren();
  const item: WorkItem | undefined = id === null ? undefined : ctx.byId.get(id);
  if (id === null || !item) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  container.classList.add('panel');
  container.setAttribute('aria-label', 'Work item details');

  const head = h('div', { class: 'panel-head' });
  const idBtn = button('panel-id', `#${id}`, () => actions.openItem(id));
  idBtn.title = 'Open in browser';
  const close = button('panel-close', '×', () => actions.select(null));
  close.setAttribute('aria-label', 'Close details');
  head.append(idBtn, close);
  container.append(head, h('h2', { class: 'panel-title' }, item.title));

  const dl = h('dl', { class: 'panel-fields' });

  const typeCell = h('span', { class: 'panel-type' });
  const typeDef = ctx.profile.types.find((t) => t.name === item.item_type);
  const hex = typeDef ? hexColor(typeDef.color) : null;
  if (hex) {
    const sw = h('span', { class: 'panel-swatch' });
    sw.style.setProperty('--swatch', hex);
    typeCell.append(sw);
  }
  typeCell.append(h('span', {}, item.item_type));
  row(dl, 'Type', typeCell);

  const blocked = isBlocked(item, ctx.profile) ? ' is-blocked' : '';
  row(dl, 'State', h('span', { class: `panel-state s-${item.state_category}${blocked}` }, item.state));

  if (item.parent !== null) {
    const parentId = item.parent;
    const parent = ctx.byId.get(parentId);
    const isCard = ctx.model.groups.some((g) => g.cells.some((c) => c.some((w) => w.id === parentId)));
    const label = parent ? `${parent.title} (#${parentId})` : `#${parentId}`;
    if (isCard)
      row(
        dl,
        'Parent',
        button('panel-link', label, () => actions.select(parentId)),
      );
    else row(dl, 'Parent', label);
  } else {
    row(dl, 'Parent', 'None');
  }

  const col = item.iteration === '' ? undefined : ctx.model.columns.find((c) => c.path === item.iteration);
  row(dl, 'Iteration', col ? col.name : 'Unplanned');
  row(dl, 'Assignee', item.assignee ?? 'Unassigned');
  if (ctx.profile.fields.points) row(dl, 'Points', item.points !== null ? String(item.points) : 'Not estimated');
  if (ctx.profile.fields.priority) row(dl, 'Priority', item.priority !== null ? String(item.priority) : 'None');

  if (item.blocked_reason) row(dl, 'Blocked', item.blocked_reason);
  else if (isBlocked(item, ctx.profile)) row(dl, 'Blocked', 'Yes (no reason given)');
  if (item.external_owner) row(dl, 'External owner', item.external_owner);
  if (item.target) {
    const late = isLate(item, ctx.asOf);
    row(
      dl,
      'Target',
      late ? h('span', { class: 'panel-overdue' }, `${isoDay(item.target)} (overdue)`) : isoDay(item.target),
    );
  }
  if (item.changed) row(dl, 'Changed', eventDay(item.changed));
  if (item.state_changed) row(dl, 'State changed', eventDay(item.state_changed));
  if (item.closed) row(dl, 'Closed', eventDay(item.closed));

  const waves = ctx.model.waves;
  if (waves) {
    const w = waves.get(id);
    const inCycle = ctx.model.cycles.some((c) => c.includes(id));
    row(dl, 'Wave', waveLabel({ wave: inCycle ? null : (w ?? null), inCycle }));
  }
  if (item.tags.length > 0) row(dl, 'Tags', item.tags.join(', '));

  const open = (ctx.links.before.get(id) ?? []).filter((p) => {
    const it = ctx.byId.get(p);
    return it && !isDone(it);
  }).length;
  row(dl, 'Ready', isReady(id, ctx.links, ctx.byId) ? 'Yes' : `No — waiting on ${open} open predecessor(s)`);
  container.append(dl);

  container.append(button('panel-open', 'Open in browser', () => actions.openItem(id)));
  container.append(linkList('Waits on', ctx.links.before.get(id) ?? [], ctx, actions));
  container.append(linkList('Blocks', ctx.links.after.get(id) ?? [], ctx, actions));

  const c = chain(id, ctx.links);
  container.append(
    h('p', { class: 'panel-muted' }, `Full chain: ${c.upstream.size} upstream, ${c.downstream.size} downstream.`),
  );
  if (canForecast(ctx, item)) container.append(forecastSection(item, ctx, actions));
}
