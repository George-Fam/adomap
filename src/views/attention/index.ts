import type { ContentView, ViewActions, ViewContext } from '../contract';
import '../../styles/attention.css';
import { cardRows, isBlocked } from '../../domain/workspace';
import { DEFAULT_STALE_DAYS, runRules, type RuleResult } from './model';
import { h } from '../shared/dom';
import { emptyState, noMatchState } from '../shared/emptyState';

const THRESHOLDS = [7, 14, 30] as const;

/** "What needs my action this week?": rule hits grouped by rule. */
export function renderAttention(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  const rows = cardRows(ctx.model);
  const cards = rows.map((r) => ({ item: r.item, column: r.column, grouped: r.group !== null }));
  const items = [...ctx.byId.values()];
  let staleDays: number = DEFAULT_STALE_DAYS;
  let visible: (id: number) => boolean = () => true;
  let selected: number | null = null;
  const collapsed = new Set<string>();
  let results: RuleResult[] = [];
  let destroyed = false;

  const root = h('div', { class: 'att' });
  const head = h('div', { class: 'att-head' });
  const total = h('strong', { class: 'att-total' });
  const chips = h('div', { class: 'att-chips' });
  const thrWrap = h('div', { class: 'att-thr' });
  thrWrap.append(h('span', { class: 'muted' }, 'Stale after'));
  const thrBtns = THRESHOLDS.map((d) => {
    const b = h('button', { class: 'att-thr-btn' }, `${d} d`);
    b.type = 'button';
    b.addEventListener('click', () => {
      staleDays = d;
      compute();
    });
    thrWrap.append(b);
    return [d, b] as const;
  });
  head.append(total, chips, thrWrap);
  const body = h('div', { class: 'att-body' });
  const foot = h('p', { class: 'att-foot muted' });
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
      const hits = r.hits.filter((hit) => isShown(hit.card, hit.id));
      sum += hits.length;
      const section = h('section', { class: 'att-group' });
      section.id = `att-${r.key}`;
      const toggle = h('button', { class: 'att-group-head' });
      toggle.type = 'button';
      const isCollapsed = collapsed.has(r.key);
      toggle.setAttribute('aria-expanded', String(!isCollapsed));
      toggle.append(
        h('span', { class: 'att-caret' }, isCollapsed ? '▸' : '▾'),
        h('span', { class: 'att-title' }, r.title),
        h('span', { class: 'att-count' }, String(hits.length)),
      );
      const list = h('div', { class: 'att-list' });
      list.hidden = isCollapsed;
      toggle.addEventListener('click', () => {
        const now = !list.hidden;
        list.hidden = now;
        if (now) collapsed.add(r.key);
        else collapsed.delete(r.key);
        toggle.setAttribute('aria-expanded', String(!now));
        (toggle.firstChild as HTMLElement).textContent = now ? '▸' : '▾';
      });
      for (const hit of hits) {
        const it = ctx.byId.get(hit.id);
        if (!it) continue;
        const row = h('button', { class: 'att-row' });
        row.type = 'button';
        row.dataset.id = String(hit.id);
        row.classList.toggle('selected', hit.id === selected);
        row.append(
          h('span', { class: 'att-id' }, `#${it.id}`),
          h('span', { class: 'att-item-title' }, it.title),
          h('span', { class: 'att-type muted' }, it.item_type),
          h('span', { class: `att-state${isBlocked(it, ctx.profile) ? ' is-blocked' : ''}` }, it.state),
          h('span', { class: 'att-detail' }, hit.detail),
        );
        row.addEventListener('click', () => actions.select(hit.id));
        list.append(row);
      }
      if (hits.length === 0) list.append(h('p', { class: 'att-none muted' }, 'Nothing here.'));
      section.append(toggle, list);
      groups.push(section);

      const chip = h('button', { class: `att-chip${hits.length === 0 ? ' zero' : ''}` }, `${r.title} ${hits.length}`);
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
    const filtered = cards.some((c) => !visible(c.item.id));
    body.replaceChildren(
      ...(sum === 0 && results.some((r) => r.off === null)
        ? [filtered ? noMatchState(actions) : emptyState('Nothing needs attention right now.')]
        : groups),
    );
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
