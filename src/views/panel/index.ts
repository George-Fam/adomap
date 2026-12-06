import '../../styles/panel.css';
import type { WorkItem } from '../../api/generated/WorkItem';
import { chain, isBlocked, isDone, isReady } from '../../domain/workspace';
import type { ViewActions, ViewContext } from '../contract';
import { isLate } from '../blockers/model';
import { hexColor } from '../map/helpers';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function button(cls: string, text: string, onClick: () => void): HTMLButtonElement {
  const b = el('button', cls, text);
  b.type = 'button';
  b.addEventListener('click', onClick);
  return b;
}

function row(dl: HTMLElement, label: string, value: Node | string): void {
  const dd = el('dd');
  dd.append(value);
  dl.append(el('dt', undefined, label), dd);
}

const day = (iso: string): string => iso.slice(0, 10);

function linkList(title: string, ids: number[], ctx: ViewContext, actions: ViewActions): HTMLElement {
  const section = el('section', 'panel-links');
  section.append(el('h3', undefined, title));
  if (ids.length === 0) {
    section.append(el('p', 'panel-muted', 'None'));
    return section;
  }
  const ul = el('ul');
  for (const other of ids) {
    const it = ctx.byId.get(other);
    const li = el('li');
    if (it && isDone(it)) li.append(el('span', 'panel-done', '✓ '));
    li.append(button('panel-link', `#${other}`, () => actions.select(other)));
    li.append(el('span', 'panel-link-title', it ? ` ${it.title}` : ''));
    ul.append(li);
  }
  section.append(ul);
  return section;
}

export function renderPanel(container: HTMLElement, ctx: ViewContext, id: number | null, actions: ViewActions): void {
  container.replaceChildren();
  const item: WorkItem | undefined = id === null ? undefined : ctx.byId.get(id);
  if (id === null || !item) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  container.classList.add('panel');
  container.setAttribute('aria-label', 'Work item details');

  const head = el('div', 'panel-head');
  const idBtn = button('panel-id', `#${id}`, () => actions.openItem(id));
  idBtn.title = 'Open in browser';
  const close = button('panel-close', '×', () => actions.select(null));
  close.setAttribute('aria-label', 'Close details');
  head.append(idBtn, close);
  container.append(head, el('h2', 'panel-title', item.title));

  const dl = el('dl', 'panel-fields');

  const typeCell = el('span', 'panel-type');
  const typeDef = ctx.profile.types.find((t) => t.name === item.item_type);
  const hex = typeDef ? hexColor(typeDef.color) : null;
  if (hex) {
    const sw = el('span', 'panel-swatch');
    sw.style.setProperty('--swatch', hex);
    typeCell.append(sw);
  }
  typeCell.append(el('span', undefined, item.item_type));
  row(dl, 'Type', typeCell);

  row(dl, 'State', el('span', `panel-state s-${item.state_category}`, item.state));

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
    row(dl, 'Target', late ? el('span', 'panel-overdue', `${day(item.target)} (overdue)`) : day(item.target));
  }
  if (item.changed) row(dl, 'Changed', day(item.changed));
  if (item.state_changed) row(dl, 'State changed', day(item.state_changed));
  if (item.closed) row(dl, 'Closed', day(item.closed));

  const waves = ctx.model.waves;
  if (waves) {
    const w = waves.get(id);
    const inCycle = ctx.model.cycles.some((c) => c.includes(id));
    row(dl, 'Wave', inCycle ? 'Cycle' : w !== undefined ? `W${w + 1}` : 'After cycle');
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
  container.append(el('p', 'panel-muted', `Full chain: ${c.upstream.size} upstream, ${c.downstream.size} downstream.`));
}
