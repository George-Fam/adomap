import '../../styles/blockers.css';
import { cardRows } from '../../domain/workspace';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { blockedRows, dependencyRows, summary, type BlockedRow, type DependencyRow } from './model';

const GUIDE_BLOCKED = 'Mark which states mean blocked in Profile → Blocked states.';
const GUIDE_DEPS = 'Mark which types are external dependencies in Profile → Dependency types.';
const GUIDE_BOTH =
  'Mark which states mean blocked and which types are external dependencies in Profile → Blocked states / Dependency types.';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function days(n: number | null): string {
  return n === null ? 'unknown' : `${n} d`;
}

function date(iso: string | null): string {
  return iso ? iso.slice(0, 10) : '—';
}

export function renderBlockers(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  const cardIds = new Set(cardRows(ctx.model).map((r) => r.item.id));
  const inp = { byId: ctx.byId, profile: ctx.profile, links: ctx.links, asOf: ctx.asOf, cardIds };
  const haveBlocked = ctx.profile.blocked_states.length > 0;
  const haveDeps = ctx.profile.dependency_types.length > 0;
  const blockedAll = haveBlocked ? blockedRows(inp) : [];
  const deps = haveDeps ? dependencyRows(inp) : { open: [], closed: [] };

  let visible: (id: number) => boolean = () => true;
  let selected: number | null = null;
  const rowEls = new Map<number, HTMLElement[]>();

  const root = el('div', 'blk-root');
  const head = el('p', 'blk-summary');
  const body = el('div', 'blk-body');
  root.append(head, body);
  container.replaceChildren(root);

  const shown = (id: number): boolean => !cardIds.has(id) || visible(id);

  function link(id: number, label: string): HTMLButtonElement {
    const b = el('button', 'blk-link', label);
    b.type = 'button';
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      actions.select(id);
    });
    return b;
  }

  function row(id: number, cells: Array<string | Node>, cls = ''): HTMLTableRowElement {
    const tr = el('tr', `blk-row ${cls}`.trim());
    tr.tabIndex = 0;
    tr.setAttribute('aria-label', `Select item ${id}`);
    tr.dataset.id = String(id);
    for (const c of cells) {
      const td = el('td');
      td.append(c);
      tr.append(td);
    }
    tr.addEventListener('click', () => actions.select(id));
    tr.addEventListener('keydown', (e) => {
      if ((e.key === 'Enter' || e.key === ' ') && e.target === tr) {
        e.preventDefault();
        actions.select(id);
      }
    });
    if (id === selected) tr.classList.add('selected');
    rowEls.set(id, [...(rowEls.get(id) ?? []), tr]);
    return tr;
  }

  function table(cols: string[]): { table: HTMLTableElement; tbody: HTMLTableSectionElement } {
    const t = el('table', 'blk-table');
    const thead = el('thead');
    const tr = el('tr');
    for (const c of cols) {
      const th = el('th', '', c);
      th.scope = 'col';
      tr.append(th);
    }
    thead.append(tr);
    const tbody = el('tbody');
    t.append(thead, tbody);
    return { table: t, tbody };
  }

  const idCell = (id: number): HTMLElement => link(id, `#${id}`);
  const under = (t: string | null): string => (t ? `under ${t}` : '—');

  function blockedRow(r: BlockedRow): HTMLTableRowElement {
    return row(r.item.id, [
      idCell(r.item.id),
      r.item.title,
      r.item.item_type,
      r.item.blocked_reason || '—',
      days(r.age),
      under(r.parentTitle),
      r.holdsUp > 0 ? `${r.holdsUp} open` : '—',
    ]);
  }

  function waitsCell(r: DependencyRow): HTMLElement {
    const d = el('div', 'blk-waits');
    if (r.parentTitle) d.append(el('div', '', `under ${r.parentTitle}`));
    if (r.waiting.length > 0) {
      const w = el('div', '', 'blocks ');
      r.waiting.slice(0, 5).forEach((o, i) => {
        if (i > 0) w.append(', ');
        w.append(link(o.id, `#${o.id}`));
      });
      if (r.waiting.length > 5) w.append(` and ${r.waiting.length - 5} more`);
      d.append(w);
    }
    if (r.affects > 0) d.append(el('div', 'blk-muted', `affects ${r.affects} open item${r.affects === 1 ? '' : 's'}`));
    if (!d.hasChildNodes()) d.append('—');
    return d;
  }

  function depRow(r: DependencyRow): HTMLTableRowElement {
    const target = el('span', r.late ? 'blk-late' : '', date(r.item.target));
    if (r.late) target.title = 'Past its target date';
    return row(r.item.id, [
      idCell(r.item.id),
      r.item.title,
      r.item.external_owner || '—',
      r.item.state,
      days(r.age),
      target,
      waitsCell(r),
    ]);
  }

  function section(title: string, count: number): HTMLElement {
    const s = el('section', 'blk-section');
    s.append(el('h3', 'blk-h', `${title} (${count})`));
    return s;
  }

  function build(): void {
    rowEls.clear();
    body.replaceChildren();
    const blocked = blockedAll.filter((r) => shown(r.item.id));
    const open = deps.open.filter((r) => shown(r.item.id));
    const closed = deps.closed.filter((r) => shown(r.item.id));
    head.textContent = !haveBlocked && !haveDeps ? '' : summary(blocked, open.length);

    if (!haveBlocked && !haveDeps) {
      body.append(el('p', 'blk-guide', GUIDE_BOTH));
      return;
    }

    const s1 = section('Blocked items', blocked.length);
    if (!haveBlocked) s1.append(el('p', 'blk-guide', GUIDE_BLOCKED));
    else if (blocked.length === 0) s1.append(el('p', 'blk-muted', 'Nothing is blocked.'));
    else {
      const t = table(['#', 'Title', 'Type', 'Reason', 'Age', 'Where', 'Holds up']);
      for (const r of blocked) t.tbody.append(blockedRow(r));
      s1.append(t.table);
    }

    const s2 = section('External dependencies', open.length);
    if (!haveDeps) s2.append(el('p', 'blk-guide', GUIDE_DEPS));
    else {
      const cols = ['#', 'Title', 'Owner', 'State', 'Age', 'Target', 'What waits on it'];
      if (open.length === 0) s2.append(el('p', 'blk-muted', 'No open external dependencies.'));
      else {
        const t = table(cols);
        for (const r of open) t.tbody.append(depRow(r));
        s2.append(t.table);
      }
      if (closed.length > 0) {
        const d = el('details', 'blk-closed');
        d.append(el('summary', '', `${closed.length} closed`));
        const t = table(cols);
        for (const r of closed) t.tbody.append(depRow(r));
        d.append(t.table);
        s2.append(d);
      }
    }
    body.append(s1, s2);
  }

  build();

  return {
    setFilter(v) {
      visible = v;
      const keep = body.scrollTop;
      build();
      body.scrollTop = keep;
    },
    setSelected(id) {
      for (const list of rowEls.values()) for (const r of list) r.classList.remove('selected');
      selected = id;
      if (id === null) return;
      const list = rowEls.get(id);
      if (!list) return;
      for (const r of list) r.classList.add('selected');
      list[0]?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
    destroy() {
      rowEls.clear();
    },
  };
}
