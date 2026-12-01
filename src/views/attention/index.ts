import type { ContentView, ViewActions, ViewContext } from '../contract';
import '../../styles/attention.css';
import { cardRows } from '../../domain/workspace';
import { runRules, type RuleResult } from './model';

const THRESHOLDS = [7, 14, 30] as const;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** "What needs my action this week?": rule hits grouped by rule. */
export function renderAttention(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  const rows = cardRows(ctx.model);
  const cards = rows.map((r) => ({ item: r.item, column: r.column, grouped: r.group !== null }));
  const items = [...ctx.byId.values()];
  let staleDays = 14;
  let visible: (id: number) => boolean = () => true;
  let selected: number | null = null;
  const collapsed = new Set<string>();
  let results: RuleResult[] = [];
  let destroyed = false;

  const root = el('div', 'att');
  const head = el('div', 'att-head');
  const total = el('strong', 'att-total');
  const chips = el('div', 'att-chips');
  const thrWrap = el('div', 'att-thr');
  thrWrap.append(el('span', 'muted', 'Stale after'));
  const thrBtns = THRESHOLDS.map((d) => {
    const b = el('button', 'att-thr-btn', `${d} d`);
    b.type = 'button';
    b.addEventListener('click', () => {
      staleDays = d;
      compute();
    });
    thrWrap.append(b);
    return [d, b] as const;
  });
  head.append(total, chips, thrWrap);
  const body = el('div', 'att-body');
  const foot = el('p', 'att-foot muted');
  root.append(head, body, foot);
  container.replaceChildren(root);

  const isShown = (card: boolean, id: number): boolean => !card || visible(id);

  function compute(): void {
    results = runRules({
      items,
      cards,
      columns: ctx.model.columns,
      profile: ctx.profile,
      asOf: ctx.asOf,
      ready: ctx.ready,
      staleDays,
    });
    for (const [d, b] of thrBtns) b.setAttribute('aria-pressed', String(d === staleDays));
    draw();
  }

  function draw(): void {
    const groups: HTMLElement[] = [];
    const chipEls: HTMLElement[] = [];
    let sum = 0;
    for (const r of results) {
      if (r.off !== null) continue;
      const hits = r.hits.filter((h) => isShown(h.card, h.id));
      sum += hits.length;
      const section = el('section', 'att-group');
      section.id = `att-${r.key}`;
      const toggle = el('button', 'att-group-head');
      toggle.type = 'button';
      const isCollapsed = collapsed.has(r.key);
      toggle.setAttribute('aria-expanded', String(!isCollapsed));
      toggle.append(
        el('span', 'att-caret', isCollapsed ? '▸' : '▾'),
        el('span', 'att-title', r.title),
        el('span', 'att-count', String(hits.length)),
      );
      const list = el('div', 'att-list');
      list.hidden = isCollapsed;
      toggle.addEventListener('click', () => {
        const now = !list.hidden;
        list.hidden = now;
        if (now) collapsed.add(r.key);
        else collapsed.delete(r.key);
        toggle.setAttribute('aria-expanded', String(!now));
        (toggle.firstChild as HTMLElement).textContent = now ? '▸' : '▾';
      });
      for (const h of hits) {
        const it = ctx.byId.get(h.id);
        if (!it) continue;
        const row = el('button', 'att-row');
        row.type = 'button';
        row.dataset.id = String(h.id);
        row.classList.toggle('selected', h.id === selected);
        row.append(
          el('span', 'att-id', `#${it.id}`),
          el('span', 'att-item-title', it.title),
          el('span', 'att-type muted', it.item_type),
          el('span', 'att-state', it.state),
          el('span', 'att-detail', h.detail),
        );
        row.addEventListener('click', () => actions.select(h.id));
        list.append(row);
      }
      if (hits.length === 0) list.append(el('p', 'att-none muted', 'Nothing here.'));
      section.append(toggle, list);
      groups.push(section);

      const chip = el('button', `att-chip${hits.length === 0 ? ' zero' : ''}`, `${r.title} ${hits.length}`);
      chip.type = 'button';
      chip.addEventListener('click', () => {
        if (collapsed.delete(r.key)) {
          list.hidden = false;
          toggle.setAttribute('aria-expanded', 'true');
          (toggle.firstChild as HTMLElement).textContent = '▾';
        }
        section.scrollIntoView({ block: 'start' });
      });
      chipEls.push(chip);
    }
    total.textContent = `${sum} to look at`;
    chips.replaceChildren(...chipEls);
    body.replaceChildren(...groups);
    const off = results.filter((r) => r.off !== null);
    foot.hidden = off.length === 0;
    foot.textContent =
      off.length === 0
        ? ''
        : `Not checked: ${off.map((r) => `${r.title} (${r.off})`).join(', ')} (field not set in profile).`;
  }

  compute();

  return {
    setFilter(v) {
      visible = v;
      if (!destroyed) draw();
    },
    setSelected(id) {
      selected = id;
      let first: Element | null = null;
      for (const row of body.querySelectorAll<HTMLElement>('.att-row')) {
        const on = id !== null && row.dataset.id === String(id);
        row.classList.toggle('selected', on);
        if (on && !first && !row.closest('[hidden]')) first = row;
      }
      first?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    },
    destroy() {
      destroyed = true;
    },
  };
}
