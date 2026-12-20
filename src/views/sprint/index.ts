import type { WorkItem } from '../../api/generated/WorkItem';
import { isFinished } from '../../domain/sprints';
import '../../styles/sprint.css';
import type { ContentView, SprintViewState, ViewActions, ViewContext } from '../contract';
import {
  BUCKETS,
  classify,
  committed,
  defaultSprint,
  recentAverage,
  sprintIndices,
  summarize,
  velocities,
  type Amount,
  type Bucket,
  type Summary,
} from '../../domain/sprintReview';
import { h } from '../shared/dom';
import { renderPace, setPaceOpen, sharedHistory } from './pace';
import { onWorkingOnlyChange, setWorkingOnlyChoice, workingOnlyChoice } from './pace/days';
import { onOverlaysChange, overlaysChoice, setOverlaysChoice } from './pace/overlays';
import type { PaceChartView } from './pace/types';
import { isoDay, plural } from '../shared/format';

const LABEL: Record<Bucket, string> = {
  done: 'Done',
  late: 'Done late',
  inProgress: 'In progress',
  blocked: 'Blocked',
  notStarted: 'Not started',
  removed: 'Removed',
};

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/**
 * The Sprint view. `state` is what the active project remembers (#58): the sprint shown first and
 * the Pace panel's choices; the view reports a change through `actions.remember`.
 */
export function renderSprint(
  container: HTMLElement,
  ctx: ViewContext,
  actions: ViewActions,
  state: SprintViewState = {},
): ContentView {
  const { model, profile } = ctx;
  const usePoints = profile.fields.points !== null;
  const unit = usePoints ? 'pts' : 'items';
  const val = (a: Amount): number => (usePoints ? a.points : a.count);
  const sprints = sprintIndices(model.columns);

  let visible: (id: number) => boolean = () => true;
  let selected: number | null = null;
  const expanded = new Set<number | null>();

  const cardsIn = (col: number, group?: number): WorkItem[] => {
    const out: WorkItem[] = [];
    model.groups.forEach((g, gi) => {
      if (group !== undefined && gi !== group) return;
      for (const it of g.cells[col] ?? []) if (visible(it.id)) out.push(it);
    });
    return out;
  };
  const openIn = (): boolean[] =>
    model.columns.map((_, i) =>
      cardsIn(i).some((it) => it.state_category !== 'completed' && it.state_category !== 'removed'),
    );

  const remembered = sprints.find((i) => model.columns[i]?.path === state.sprint);
  let chosen: number | null = remembered ?? defaultSprint(model.columns, ctx.asOf, openIn());
  // The Pace choices are the project's: absent ones take the defaults, not another project's.
  setPaceOpen(state.pace?.open ?? false);
  setOverlaysChoice(state.pace?.overlays ?? []);
  setWorkingOnlyChoice(state.pace?.workingOnly ?? false);
  const stopOverlays = onOverlaysChange(() => actions.remember?.({ pace: { overlays: [...overlaysChoice()] } }));
  const stopWorkingOnly = onWorkingOnlyChange(() => actions.remember?.({ pace: { workingOnly: workingOnlyChoice() } }));
  /** History answers shared by the pace charts until the next data update rebuilds the view. */
  const history = sharedHistory(actions.loadHistory);
  let pace: PaceChartView | null = null;

  const root = h('div', { class: 'sprint-root' });
  container.replaceChildren(root);

  const onItem = (id: number): void => actions.select(id);

  function itemRow(it: WorkItem, finish: string | null): HTMLElement {
    const b = h('button', { class: 'sprint-item' });
    b.type = 'button';
    b.dataset.id = String(it.id);
    b.classList.toggle('selected', it.id === selected);
    const bucket = classify(it, finish, profile);
    b.dataset.bucket = bucket;
    b.append(h('span', { class: 'sprint-item-id' }, `#${it.id}`), h('span', { class: 'sprint-item-title' }, it.title));
    b.append(h('span', { class: 'sprint-item-state' }, it.state));
    if (usePoints && it.points !== null) b.append(h('span', { class: 'sprint-item-pts' }, `${fmt(it.points)} pts`));
    b.addEventListener('click', () => onItem(it.id));
    return b;
  }

  function bar(s: Summary): HTMLElement {
    const total = (['done', 'late', 'inProgress', 'blocked', 'notStarted'] as Bucket[]).reduce(
      (n, k) => n + val(s[k]),
      0,
    );
    const wrap = h('div', { class: 'sprint-bar' });
    wrap.setAttribute('role', 'img');
    wrap.setAttribute(
      'aria-label',
      (['done', 'late', 'inProgress', 'blocked', 'notStarted'] as Bucket[])
        .map((k) => `${LABEL[k]} ${fmt(val(s[k]))}`)
        .join(', '),
    );
    for (const k of ['done', 'late', 'inProgress', 'blocked', 'notStarted'] as Bucket[]) {
      const v = val(s[k]);
      if (v <= 0 || total <= 0) continue;
      const seg = h('span', { class: `sprint-seg sprint-seg-${k}` });
      seg.style.setProperty('--w', `${(v / total) * 100}%`);
      wrap.append(seg);
    }
    return wrap;
  }

  /** The Sprint view's selection path: the picker, the arrows and the pace charts all end here. */
  function go(i: number): void {
    if (i === chosen || !sprints.includes(i)) return;
    chosen = i;
    const path = model.columns[i]?.path;
    if (path) actions.remember?.({ sprint: path });
    render();
  }

  function render(): void {
    pace?.destroy();
    pace = null;
    root.replaceChildren();
    if (chosen === null) {
      root.append(h('p', { class: 'sprint-empty' }, 'No iterations in this project.'));
      return;
    }
    const cur: number = chosen;
    const col = model.columns[cur];
    if (!col) return;
    const finish = col.finish;

    // Header.
    const head = h('div', { class: 'sprint-head' });
    const pos = sprints.indexOf(chosen);
    const prev = h('button', { class: 'sprint-nav' }, '‹');
    prev.type = 'button';
    prev.title = 'Previous sprint';
    prev.setAttribute('aria-label', 'Previous sprint');
    prev.disabled = pos <= 0;
    const next = h('button', { class: 'sprint-nav' }, '›');
    next.type = 'button';
    next.title = 'Next sprint';
    next.setAttribute('aria-label', 'Next sprint');
    next.disabled = pos < 0 || pos >= sprints.length - 1;
    const sel = h('select', { class: 'sprint-select' });
    sel.setAttribute('aria-label', 'Sprint');
    for (const i of sprints) {
      const o = h('option', {}, model.columns[i]?.name ?? '');
      o.value = String(i);
      o.selected = i === chosen;
      sel.append(o);
    }
    prev.addEventListener('click', () => go(sprints[pos - 1] ?? chosen ?? 0));
    next.addEventListener('click', () => go(sprints[pos + 1] ?? chosen ?? 0));
    sel.addEventListener('change', () => go(Number(sel.value)));
    const range = [col.start, col.finish].map((d) => isoDay(d, '?')).join(' to ');
    const finished = isFinished(col, ctx.asOf);
    head.append(
      prev,
      sel,
      next,
      h('span', { class: 'sprint-range' }, col.start || col.finish ? range : 'no dates'),
      h('span', { class: 'sprint-status' }, finished ? 'finished' : ''),
    );
    root.append(head);

    const items = cardsIn(chosen);
    const sum = summarize(items, finish, profile);
    if (items.length === 0) {
      const planned = sprints.some((i) => model.groups.some((g) => (g.cells[i]?.length ?? 0) > 0));
      const level = profile.levels[model.cardLevel]?.name;
      root.append(
        h(
          'p',
          { class: 'sprint-empty' },
          planned
            ? 'No cards in this sprint (with the current filters).'
            : `No ${level ?? 'cards at this level'} are planned in any sprint. Sprints usually hold a lower level: pick one in Cards.`,
        ),
      );
    }

    // Tiles.
    const com = committed(sum);
    const tiles = h('div', { class: 'sprint-tiles' });
    const tile = (label: string, a: Amount, cls: string): void => {
      const t = h('div', { class: `sprint-tile ${cls}` });
      t.append(h('div', { class: 'sprint-tile-n' }, fmt(val(a))), h('div', { class: 'sprint-tile-l' }, label));
      const sub = usePoints ? plural(a.count, 'item') : '';
      if (sub) t.append(h('div', { class: 'sprint-tile-sub' }, sub));
      tiles.append(t);
    };
    tile('Committed', com, 'sprint-tile-committed');
    for (const b of BUCKETS) tile(LABEL[b], sum[b], `sprint-tile-${b}`);
    tiles.style.setProperty('--tiles', String(tiles.childElementCount));
    root.append(tiles);

    // Pace charts.
    pace = renderPace(root, {
      view: ctx,
      sprint: cur,
      usePoints,
      visible,
      selectSprint: go,
      actions,
      setCardLevel: (level) => actions.setCardLevel(level),
      history,
      onOpenChange: (open) => actions.remember?.({ pace: { open } }),
    });

    // Groups.
    const gsec = h('section', { class: 'sprint-section' });
    gsec.append(h('h3', {}, 'By group'));
    model.groups.forEach((g, gi) => {
      const gi_items = cardsIn(cur, gi);
      if (gi_items.length === 0) return;
      const gs = summarize(gi_items, finish, profile);
      const key = g.item?.id ?? null;
      const open = expanded.has(key);
      const row = h('div', { class: 'sprint-group' });
      const btn = h('button', { class: 'sprint-group-head' });
      btn.type = 'button';
      btn.setAttribute('aria-expanded', String(open));
      const gc = committed(gs);
      btn.append(
        h('span', { class: 'sprint-caret' }, open ? '▾' : '▸'),
        h('span', { class: 'sprint-group-name' }, g.item ? `#${g.item.id} ${g.item.title}` : 'Ungrouped'),
        bar(gs),
        h('span', { class: 'sprint-group-n' }, `${fmt(val(gs.done) + val(gs.late))} / ${fmt(val(gc))} ${unit}`),
      );
      btn.addEventListener('click', () => {
        if (expanded.has(key)) expanded.delete(key);
        else expanded.add(key);
        render();
      });
      row.append(btn);
      if (open) {
        const list = h('div', { class: 'sprint-list' });
        for (const it of gi_items) list.append(itemRow(it, finish));
        row.append(list);
      }
      gsec.append(row);
    });
    root.append(gsec);

    // Carry-over.
    if (finished) {
      const carry = items.filter((it) => {
        const b = classify(it, finish, profile);
        return b !== 'done' && b !== 'late' && b !== 'removed';
      });
      const csec = h('section', { class: 'sprint-section' });
      const total = carry.reduce((n, it) => n + (usePoints ? (it.points ?? 0) : 1), 0);
      csec.append(h('h3', {}, `Carried over (${plural(carry.length, 'item')}, ${fmt(total)} ${unit})`));
      if (carry.length === 0) csec.append(h('p', { class: 'sprint-muted' }, 'Nothing left open.'));
      const list = h('div', { class: 'sprint-list' });
      for (const it of carry) list.append(itemRow(it, finish));
      csec.append(list);
      root.append(csec);
    }

    // Velocity.
    const perSprint = new Map<number, Summary>();
    for (const i of sprints) perSprint.set(i, summarize(cardsIn(i), model.columns[i]?.finish ?? null, profile));
    const vel = velocities(model.columns, perSprint, ctx.asOf, cur, usePoints);
    const vsec = h('section', { class: 'sprint-section' });
    vsec.append(h('h3', {}, 'Plan'));
    const before = vel.filter((v) => v.index < cur).map((v) => v.value);
    const avg = recentAverage(before);
    const compare = (idx: number, label: string): void => {
      const c = model.columns[idx];
      if (!c) return;
      const planned = val(committed(perSprint.get(idx) ?? summarize([], null, profile)));
      const line = h('p', { class: 'sprint-plan' });
      if (avg === null) {
        line.textContent = `${label}${c.name}: planned ${fmt(planned)} ${unit} (no finished sprints to compare)`;
      } else {
        const over = planned > avg * 1.1;
        line.textContent = `${label}${c.name}: planned ${fmt(planned)} ${unit} vs avg ${fmt(avg)} ${unit} done (last ${Math.min(3, before.length)})`;
        line.classList.toggle('sprint-plan-over', over);
        if (over) line.textContent += ' - above recent pace';
      }
      vsec.append(line);
    };
    compare(cur, '');
    const nextIdx = sprints[sprints.indexOf(cur) + 1];
    if (nextIdx !== undefined) compare(nextIdx, 'Next: ');
    root.append(vsec);
  }

  render();

  return {
    setFilter(v) {
      visible = v;
      render();
    },
    setSelected(id) {
      selected = id;
      for (const b of root.querySelectorAll<HTMLElement>('.sprint-item')) {
        const on = b.dataset.id === String(id);
        b.classList.toggle('selected', on);
        if (on) b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      }
    },
    destroy() {
      stopOverlays();
      stopWorkingOnly();
      pace?.destroy();
      pace = null;
      root.replaceChildren();
    },
  };
}
