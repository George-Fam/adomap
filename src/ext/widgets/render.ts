/**
 * The widgets' DOM: a title, the body of the widget's kind, and a footer with the team and the age
 * of the data. The charts and the summary bar are the Sprint view's own renderers; only the layout
 * around them is here.
 */
import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { levelNoun } from '../../domain/pace/points';
import { isFinished } from '../../domain/sprints';
import { h } from '../../views/shared/dom';
import { isoDay, plural } from '../../views/shared/format';
import { burndown } from '../../views/sprint/pace/burndown';
import type { PaceChartView } from '../../views/sprint/pace/types';
import { renderSummaryBar } from '../../views/sprint/summaryBar';
import { heldUp, sprintSummary, type WidgetView } from './model';
import type { WidgetKind } from './settings';

/** Where the user sets adomap up; the widgets only read what the hub saved. */
export const SETUP_TEXT = 'Set up adomap first: open Boards → adomap.';

/** The fixed sizes, in dashboard cells; `vss-extension.json` declares the same `supportedSizes`. */
export const SIZES: Record<WidgetKind, ReadonlyArray<{ columnSpan: number; rowSpan: number }>> = {
  burndown: [
    { columnSpan: 3, rowSpan: 2 },
    { columnSpan: 4, rowSpan: 2 },
    { columnSpan: 4, rowSpan: 3 },
  ],
  summary: [
    { columnSpan: 2, rowSpan: 1 },
    { columnSpan: 3, rowSpan: 1 },
    { columnSpan: 4, rowSpan: 1 },
  ],
  heldup: [
    { columnSpan: 1, rowSpan: 1 },
    { columnSpan: 2, rowSpan: 1 },
  ],
};

/** A dashboard cell and the gap between cells, in px (`WidgetSizeConverter` of the extension API). */
export const CELL_PX = 160;
export const GAP_PX = 10;

/** The pixel size of a widget `span` cells wide or high. */
export function spanPx(span: number): number {
  return span * CELL_PX + (span - 1) * GAP_PX;
}

export interface WidgetFrame {
  root: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
  foot: HTMLElement;
}

/** The widget's frame: title (the name the dashboard gives it), an empty body and footer. */
export function frame(root: HTMLElement, name: string, size: { columnSpan: number; rowSpan: number }): WidgetFrame {
  root.className = 'widget adomap-widget';
  root.dataset.cols = String(size.columnSpan);
  root.dataset.rows = String(size.rowSpan);
  const body = h('div', { class: 'aw-body' });
  const foot = h('p', { class: 'aw-foot' });
  const title = h('h2', { class: 'aw-title title', title: name }, name);
  root.replaceChildren(title, body, foot);
  return { root, title, body, foot };
}

/** A message in place of the body: the set-up note, a failure, an empty sprint. */
export function message(f: WidgetFrame, text: string, kind: 'info' | 'error' = 'info'): void {
  f.body.replaceChildren(
    h(
      'p',
      { class: `aw-message${kind === 'error' ? ' aw-error' : ''}`, role: kind === 'error' ? 'alert' : 'status' },
      text,
    ),
  );
}

/** "Atlas Team · 4 min ago": the scope and how old the data is. */
export function footText(team: string, fetchedAt: number, nowSecs: number): string {
  const mins = Math.max(0, Math.floor((nowSecs - fetchedAt) / 60));
  const age = mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : `${plural(Math.floor(mins / 60), 'hour')} ago`;
  return `${team || 'Project'} · ${age}`;
}

export interface RenderDeps {
  /** History of the widget's team; never rejects. Taken in turns with the other widgets. */
  history(request: HistoryRequest): Promise<HistoryResult | AppError>;
  openItem(id: number): void;
}

/** The sprint's name and dates, above the sprint widgets' body. */
function sprintLine(view: WidgetView, sprint: number): HTMLElement {
  const col = view.ctx.model.columns[sprint];
  const range = col && (col.start || col.finish) ? [col.start, col.finish].map((d) => isoDay(d, '?')).join(' to ') : '';
  const done = col && isFinished(col, view.ctx.asOf) ? ' (finished)' : '';
  return h(
    'p',
    { class: 'aw-sprint' },
    h('span', { class: 'aw-sprint-name' }, `${col?.name ?? ''}${done}`),
    range && h('span', { class: 'aw-sprint-range' }, range),
  );
}

/** Draws the body of `kind`. Returns what to tear down before the next draw. */
export function renderBody(f: WidgetFrame, kind: WidgetKind, view: WidgetView, deps: RenderDeps): PaceChartView {
  const none = { destroy: () => undefined };
  if (kind === 'heldup') {
    renderHeldUp(f, view, deps);
    return none;
  }
  const cur = sprintSummary(view);
  if (!cur) {
    message(f, 'No sprints for this team.');
    return none;
  }
  if (kind === 'summary') {
    const level = view.pointedLevel;
    const noun = level === null ? undefined : (n: number): string => levelNoun(view.ctx.profile, level, n);
    f.body.replaceChildren(sprintLine(view, cur.sprint), renderSummaryBar(cur.summary, view.usePoints, noun));
    return none;
  }
  const host = h('div', { class: 'aw-chart' });
  f.body.replaceChildren(sprintLine(view, cur.sprint), host);
  // Fixed size: the plot takes what the title, sprint line, legend, status line and footer leave.
  // A first guess, then smaller while the chart overflows its box (a legend in two rows, a long
  // status line): the history answers are shared, so drawing again sends no request.
  const width = Math.max(120, host.clientWidth || spanPx(Number(f.root.dataset.cols ?? 4)) - 24);
  let height = Math.max(MIN_PLOT_PX, spanPx(Number(f.root.dataset.rows ?? 2)) - RESERVED_PX);
  const draw = (): PaceChartView =>
    burndown.render(host, {
      view: view.ctx,
      sprint: cur.sprint,
      usePoints: view.usePoints,
      visible: () => true,
      selectSprint: () => undefined,
      actions: { select: (id) => id !== null && deps.openItem(id), openItem: deps.openItem },
      history: deps.history,
      headless: { width, workingOnly: false, overlays: [], height },
    });
  let chart = draw();
  const fit = new MutationObserver(() => {
    const over = host.scrollHeight - host.clientHeight;
    if (over <= 0 || height <= MIN_PLOT_PX) return;
    height = Math.max(MIN_PLOT_PX, height - over);
    chart.destroy();
    chart = draw();
  });
  fit.observe(host, { childList: true, subtree: true });
  return {
    destroy() {
      fit.disconnect();
      chart.destroy();
    },
  };
}

/** The smallest burndown plot drawn, in px; below it the chart is cut rather than squashed. */
const MIN_PLOT_PX = 90;
/** Height in px around the burndown's plot: title, sprint line, legend, status line, footer, padding. */
const RESERVED_PX = 128;

function renderHeldUp(f: WidgetFrame, view: WidgetView, deps: RenderDeps): void {
  const m = heldUp(view.ctx);
  if (!m.hasBlocked && !m.hasDeps) {
    message(
      f,
      'Mark which states mean blocked and which types are external dependencies in Boards → adomap → Profile.',
    );
    return;
  }
  const total = m.blocked + m.deps;
  const parts = [
    m.hasBlocked && `${m.blocked} blocked`,
    m.hasDeps && `${m.deps} open external dependenc${m.deps === 1 ? 'y' : 'ies'}`,
  ].filter((p): p is string => typeof p === 'string');
  const count = h(
    'p',
    { class: 'aw-count', 'aria-label': `${total} held up: ${parts.join(', ')}` },
    h('span', { class: 'aw-count-n' }, String(total)),
    h('span', { class: 'aw-count-label' }, 'held up'),
  );
  const split = h('p', { class: 'aw-split' }, parts.join(' · '));
  const out: HTMLElement[] = [count, split];
  if (m.worst) {
    const w = m.worst;
    const lead = w.kind === 'blocked' ? 'Worst blocked' : 'Worst dependency';
    const item = h(
      'button',
      { type: 'button', class: 'aw-worst', title: `${lead}: #${w.item.id} ${w.item.title}. Open it.` },
      h('span', { class: 'aw-worst-lead' }, lead),
      h('span', { class: 'aw-worst-title' }, `#${w.item.id} ${w.item.title}`),
      h(
        'span',
        { class: 'aw-worst-meta' },
        h(
          'span',
          { class: `chip ${w.kind === 'blocked' ? 'is-blocked' : `s-${w.item.state_category}`}` },
          w.item.state,
        ),
        w.age !== null ? ` ${w.age} d` : '',
        w.holds > 0 ? ` · holds up ${w.holds}` : '',
      ),
    );
    item.addEventListener('click', () => deps.openItem(w.item.id));
    out.push(item);
  } else if (total === 0) {
    out.push(h('p', { class: 'aw-split' }, 'Nothing is held up.'));
  }
  f.body.replaceChildren(...out);
}
