import '../../styles/table.css';
import { cardRows, isBlocked, isDone } from '../../domain/workspace';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { nextSort, sortRows, type ColumnKey, type SortState, type TableRow } from './rows';
import { h } from '../shared/dom';
import { waveLabel } from '../shared/format';
import { noCardsState, noMatchState } from '../shared/emptyState';

interface Column {
  key: ColumnKey;
  label: string;
  cls: string;
}

export function renderTable(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  const { model, profile } = ctx;
  const hasWaves = model.waves !== null;
  const cycleIds = new Set(model.cycles.flat());

  const rows: TableRow[] = cardRows(model).map((c) => ({
    item: c.item,
    groupTitle: c.group?.title ?? 'Ungrouped',
    groupIndex: model.groups.findIndex((g) => g.item === c.group),
    column: c.column,
    columnName: model.columns[c.column]?.name ?? '',
    wave: model.waves?.get(c.item.id) ?? null,
    inCycle: cycleIds.has(c.item.id),
    waits: ctx.links.before.get(c.item.id) ?? [],
  }));

  const columns: Column[] = [
    { key: 'id', label: 'ID', cls: 'col-id' },
    { key: 'title', label: 'Title', cls: 'col-title' },
    { key: 'type', label: 'Type', cls: 'col-type' },
    { key: 'group', label: profile.levels[model.groupLevel]?.name ?? 'Group', cls: 'col-group' },
    { key: 'state', label: 'State', cls: 'col-state' },
    { key: 'iteration', label: 'Iteration', cls: 'col-iter' },
    { key: 'assignee', label: 'Assignee', cls: 'col-assignee' },
  ];
  if (profile.fields.points) columns.push({ key: 'points', label: 'Points', cls: 'col-num' });
  if (profile.fields.priority) columns.push({ key: 'priority', label: 'Priority', cls: 'col-num' });
  if (hasWaves) columns.push({ key: 'wave', label: 'Wave', cls: 'col-wave' });
  columns.push({ key: 'waits', label: 'Waits on', cls: 'col-waits' });

  if (rows.length === 0) {
    container.replaceChildren(h('div', { class: 'tbl-root' }, noCardsState(ctx, actions)));
    return { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
  }

  const root = h('div', { class: 'tbl-root' });
  const count = h('div', { class: 'tbl-count' });
  count.setAttribute('role', 'status');
  const scroll = h('div', { class: 'tbl-scroll' });
  const table = h('table', { class: 'tbl' });
  const thead = h('thead');
  const headRow = h('tr');
  const tbody = h('tbody');

  let sort: SortState | null = null;
  const ths = new Map<ColumnKey, HTMLTableCellElement>();
  for (const col of columns) {
    const th = h('th', { class: col.cls });
    th.scope = 'col';
    const btn = h('button', { class: 'tbl-sort' }, col.label);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      sort = nextSort(sort, col.key);
      applySort();
    });
    th.append(btn);
    headRow.append(th);
    ths.set(col.key, th);
  }
  thead.append(headRow);

  const trs = new Map<number, HTMLTableRowElement>();
  const cellText = (r: TableRow, key: ColumnKey): string => {
    switch (key) {
      case 'title':
        return r.item.title;
      case 'type':
        return r.item.item_type;
      case 'group':
        return r.groupTitle;
      case 'iteration':
        return r.columnName;
      case 'assignee':
        return r.item.assignee ?? '';
      case 'points':
        return r.item.points === null ? '' : String(r.item.points);
      case 'priority':
        return r.item.priority === null ? '' : String(r.item.priority);
      case 'wave':
        return waveLabel(r);
      case 'waits':
        return r.waits.map((p) => `#${p}`).join(', ');
      default:
        return '';
    }
  };

  for (const r of rows) {
    const id = r.item.id;
    const tr = h('tr', { class: isDone(r.item) ? 'tbl-row done' : 'tbl-row' });
    tr.tabIndex = 0;
    tr.setAttribute('aria-selected', 'false');
    tr.addEventListener('click', () => actions.select(id));
    tr.addEventListener('keydown', (e) => {
      if (e.target !== tr) return;
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        actions.select(id);
      }
    });
    for (const col of columns) {
      const td = h('td', { class: col.cls });
      if (col.key === 'id') {
        const link = h('button', { class: 'tbl-id' }, String(id));
        link.type = 'button';
        link.title = 'Open in browser';
        link.addEventListener('click', (e) => {
          e.stopPropagation();
          actions.openItem(id);
        });
        td.append(link);
      } else if (col.key === 'state') {
        td.classList.add(`s-${r.item.state_category}`);
        if (isBlocked(r.item, profile)) td.classList.add('is-blocked');
        td.textContent = r.item.state;
      } else {
        td.textContent = cellText(r, col.key);
      }
      tr.append(td);
    }
    trs.set(id, tr);
  }

  let visible: (id: number) => boolean = () => true;

  function updateCount(): void {
    let shown = 0;
    for (const r of rows) if (visible(r.item.id)) shown += 1;
    count.textContent = `${shown} of ${rows.length} cards`;
    none.hidden = shown > 0;
  }

  function applySort(): void {
    for (const [key, th] of ths) {
      if (sort !== null && sort.key === key) {
        th.setAttribute('aria-sort', sort.dir === 'asc' ? 'ascending' : 'descending');
      } else th.removeAttribute('aria-sort');
    }
    const frag = document.createDocumentFragment();
    for (const r of sortRows(rows, sort)) {
      const tr = trs.get(r.item.id);
      if (tr) frag.append(tr);
    }
    tbody.append(frag);
  }

  table.append(thead, tbody);
  scroll.append(table);
  const none = noMatchState(actions);
  none.hidden = true;
  root.append(count, none, scroll);
  container.replaceChildren(root);
  applySort();
  updateCount();

  return {
    setFilter(v) {
      visible = v;
      for (const [id, tr] of trs) tr.classList.toggle('hidden', !v(id));
      updateCount();
    },
    setSelected(id) {
      for (const [rid, tr] of trs) {
        const on = rid === id;
        tr.classList.toggle('sel', on);
        tr.setAttribute('aria-selected', String(on));
      }
      if (id !== null) trs.get(id)?.scrollIntoView({ block: 'nearest' });
    },
    destroy() {
      // No window or document listeners to remove.
    },
  };
}
