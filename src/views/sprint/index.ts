import type { WorkItem } from '../../api/generated/WorkItem';
import { isFinished } from '../../domain/sprints';
import '../../styles/sprint.css';
import type { ContentView, SprintViewState, ViewActions, ViewContext } from '../contract';
import {
  classify,
  committed,
  defaultSprint,
  recentAverage,
  sprintIndices,
  summarize,
  velocities,
  type Amount,
  type Summary,
} from '../../domain/sprintReview';
import { h } from '../shared/dom';
import { levelNoun, pointedInput, pointedWork } from '../../domain/pace/points';
import { renderPace, sharedHistory } from './pace';
import { parseOverlays, type Overlay } from './pace/overlays';
import { BAR_BUCKETS, BUCKET_LABEL as LABEL, renderSummaryBar } from './summaryBar';
import type { PaceChartView, PacePrefs } from './pace/types';
import { isoDay, plural } from '../shared/format';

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
  // The summary counts the level below the cards that carries the story points when the cards have
  // none, as the pace charts and the dashboard widget do (`pointedInput`).
  const pointed = usePoints
    ? pointedInput(
        {
          model,
          profile,
          links: ctx.links,
          asOf: ctx.asOf,
          calendar: ctx.calendar,
          sprint: 0,
          usePoints,
          visible: (id) => visible(id),
        },
        ctx.byId.values(),
      )
    : null;
  const pointedLevel = pointed && pointed.model.cardLevel !== model.cardLevel ? pointed : null;
  /** The summary's items in column `col` and what they are called. */
  const summaryWork = (col: number): { items: WorkItem[]; noun?: (n: number) => string } => {
    if (!pointedLevel) return { items: cardsIn(col) };
    const items = (pointedLevel.model.groups[0]?.cells[col] ?? []).filter((it) => pointedLevel.visible(it.id));
    const level = pointedLevel.model.cardLevel;
    return { items, noun: (n) => levelNoun(profile, level, n) };
  };
  /**
   * The By group rows' work in column `col`: each group's cards, and what its summary counts (the
   * cards, or their items of the pointed level as the summary counts them, `pointedWork`). Pointed
   * items with no card ancestor in any group go to the Ungrouped row, so the rows add up to the summary.
   */
  const groupWork = (col: number): { gi: number | null; cards: WorkItem[]; work: WorkItem[] }[] => {
    const rows = model.groups.map((_, gi) => ({
      gi: gi as number | null,
      cards: cardsIn(col, gi),
      work: [] as WorkItem[],
    }));
    if (!pointedLevel) {
      for (const r of rows) r.work = r.cards;
      return rows;
    }
    const inCol = summaryWork(col).items;
    const placed = new Set<number>();
    model.groups.forEach((g, gi) => {
      const cards = new Set(g.cells.flatMap((c) => c.map((it) => it.id)));
      const under = new Set((pointedWork(profile, model, ctx.byId.values(), cards)?.items ?? []).map((it) => it.id));
      const row = rows[gi];
      if (!row) return;
      row.work = inCol.filter((it) => under.has(it.id) && !placed.has(it.id));
      for (const it of row.work) placed.add(it.id);
    });
    const rest = inCol.filter((it) => !placed.has(it.id));
    if (rest.length > 0) {
      const ungrouped = rows.find((r) => r.gi !== null && model.groups[r.gi]?.item === null);
      if (ungrouped) ungrouped.work.push(...rest);
      else rows.push({ gi: null, cards: [], work: rest });
    }
    return rows;
  };
  const openIn = (): boolean[] =>
    model.columns.map((_, i) =>
      cardsIn(i).some((it) => it.state_category !== 'completed' && it.state_category !== 'removed'),
    );

  const remembered = sprints.find((i) => model.columns[i]?.path === state.sprint);
  let chosen: number | null = remembered ?? defaultSprint(model.columns, ctx.asOf, openIn());
  // The Pace choices are the project's: absent ones take the defaults, not another project's.
  let paceOpen = state.pace?.open ?? false;
  let teamsOpen = state.pace?.teamsOpen ?? false;
  let workingOnly = state.pace?.workingOnly ?? false;
  const overlays = parseOverlays(state.pace?.overlays);
  const workingOnlyListeners = new Set<(source: Element | null) => void>();
  const pacePrefs: PacePrefs = {
    get open() {
      return paceOpen;
    },
    onOpenChange(open) {
      paceOpen = open;
      actions.remember?.({ pace: { open } });
    },
    get teamsOpen() {
      return teamsOpen;
    },
    onTeamsOpenChange(open) {
      teamsOpen = open;
      actions.remember?.({ pace: { teamsOpen: open } });
    },
    get workingOnly() {
      return workingOnly;
    },
    toggleWorkingOnly(source) {
      workingOnly = !workingOnly;
      actions.remember?.({ pace: { workingOnly } });
      for (const l of [...workingOnlyListeners]) l(source);
    },
    onWorkingOnlyChange(listener) {
      workingOnlyListeners.add(listener);
      return () => workingOnlyListeners.delete(listener);
    },
    overlays,
    toggleOverlay(overlay: Overlay) {
      if (!overlays.delete(overlay)) overlays.add(overlay);
      actions.remember?.({ pace: { overlays: [...overlays] } });
    },
  };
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
    const total = BAR_BUCKETS.reduce((n, k) => n + val(s[k]), 0);
    const wrap = h('div', { class: 'sprint-bar' });
    wrap.setAttribute('role', 'img');
    wrap.setAttribute('aria-label', BAR_BUCKETS.map((k) => `${LABEL[k]} ${fmt(val(s[k]))}`).join(', '));
    for (const k of BAR_BUCKETS) {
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

    // Summary: the committed total and a bar of it by status.
    const work = summaryWork(cur);
    root.append(renderSummaryBar(summarize(work.items, finish, profile), usePoints, work.noun));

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
      prefs: pacePrefs,
    });

    // Groups.
    const gsec = h('section', { class: 'sprint-section' });
    gsec.append(h('h3', {}, 'By group'));
    for (const { gi, cards: gi_items, work: gi_work } of groupWork(cur)) {
      if (gi_items.length === 0 && gi_work.length === 0) continue;
      const g = gi === null ? undefined : model.groups[gi];
      const gs = summarize(gi_work, finish, profile);
      const key = g?.item?.id ?? null;
      const open = expanded.has(key);
      const row = h('div', { class: 'sprint-group' });
      const btn = h('button', { class: 'sprint-group-head' });
      btn.type = 'button';
      btn.setAttribute('aria-expanded', String(open));
      const gc = committed(gs);
      const n = h('span', { class: 'sprint-group-n' }, `${fmt(val(gs.done) + val(gs.late))} / ${fmt(val(gc))} ${unit}`);
      if (pointedLevel) n.title = `Points of ${levelNoun(profile, pointedLevel.model.cardLevel, 2)}`;
      btn.append(
        h('span', { class: 'sprint-caret' }, open ? '▾' : '▸'),
        h('span', { class: 'sprint-group-name' }, g?.item ? `#${g.item.id} ${g.item.title}` : 'Ungrouped'),
        bar(gs),
        n,
      );
      btn.addEventListener('click', () => {
        if (expanded.has(key)) expanded.delete(key);
        else expanded.add(key);
        render();
      });
      row.append(btn);
      if (open) {
        const list = h('div', { class: 'sprint-list' });
        for (const it of gi_items.length > 0 ? gi_items : gi_work) list.append(itemRow(it, finish));
        row.append(list);
      }
      gsec.append(row);
    }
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
    // On the level the summary counts (`summaryWork`): the cards, or their items that carry the points.
    for (const i of sprints)
      perSprint.set(i, summarize(summaryWork(i).items, model.columns[i]?.finish ?? null, profile));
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
      pace?.destroy();
      pace = null;
      root.replaceChildren();
    },
  };
}
