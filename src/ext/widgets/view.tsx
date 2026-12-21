import { FluentProvider } from '@fluentui/react-components';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { levelNoun } from '../../domain/pace/points';
import type { Summary } from '../../domain/sprintReview';
import { isFinished } from '../../domain/sprints';
import '../../styles/fluent.css';
import { useFluentTheme, useThemeVariables } from '../../views/shared/theme';
import { isoDay } from '../../views/shared/format';
import type { PaceContext } from '../../views/sprint/pace/types';
import { SummaryBar } from '../../views/sprint/summaryBarView';
import type { WidgetView } from './model';
import { MIN_PLOT_PX, RESERVED_PX, spanPx, type RenderDeps, type WidgetBody } from './render';

/** Loaded when a Held up widget is drawn: the other widgets draw no Fluent control. */
const HeldUpBody = lazy(() => import('./heldup').then((m) => ({ default: m.HeldUpBody })));
/**
 * Transition only: the burndown chart not converted to React yet, drawn by its `render` into an
 * element React leaves empty. Loaded when a Burndown widget is drawn: the chart and its scales.
 */
function BurndownView({ ctx }: { ctx: PaceContext }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const host = ref.current;
    if (!host) return;
    let view: { destroy(): void } | null = null;
    let gone = false;
    void import('../../views/sprint/pace/burndown').then(({ burndown }) => {
      if (!gone) view = burndown.render?.(host, ctx) ?? null;
    });
    return () => {
      gone = true;
      view?.destroy();
      host.replaceChildren();
    };
  }, [ctx]);
  return <div ref={ref} />;
}

export interface WidgetScreen {
  /** The name the dashboard gives the widget. */
  name: string;
  size: { columnSpan: number; rowSpan: number };
  body: WidgetBody;
  /** The footer: the team and the age of the data. Empty while there is no data. */
  foot: string;
  /** The server's warnings, in the footer's tooltip. */
  warnings: string;
}

/** The page's theme (Fluent's tokens on `<html>`, as the hub), then the widget. */
function WidgetPage({ screen }: { screen: WidgetScreen }) {
  const { theme, variant } = useFluentTheme('extension');
  useThemeVariables(theme, variant);
  const { name, foot, warnings, body } = screen;
  return (
    <FluentProvider theme={theme}>
      {/* One row high, the footer is hidden: the title's tooltip says it. */}
      <h2 className="aw-title title" title={foot ? `${name}\n${foot}` : name}>
        {name}
      </h2>
      <div className="aw-body">
        <WidgetBodyView body={body} cols={screen.size.columnSpan} rows={screen.size.rowSpan} />
      </div>
      <p className="aw-foot" title={warnings || undefined}>
        {foot}
      </p>
    </FluentProvider>
  );
}

function WidgetBodyView({ body, cols, rows }: { body: WidgetBody; cols: number; rows: number }) {
  switch (body.kind) {
    case 'message':
      return (
        <p
          className={`aw-message${body.tone === 'error' ? ' aw-error' : ''}`}
          role={body.tone === 'error' ? 'alert' : 'status'}
        >
          {body.text}
        </p>
      );
    case 'summary':
      return (
        <>
          <SprintLine view={body.view} sprint={body.sprint} />
          <SprintSummary view={body.view} summary={body.summary} />
        </>
      );
    case 'burndown':
      return (
        <>
          <SprintLine view={body.view} sprint={body.sprint} />
          <BurndownChart view={body.view} sprint={body.sprint} deps={body.deps} cols={cols} rows={rows} />
        </>
      );
    case 'heldup':
      return (
        <Suspense fallback={null}>
          <HeldUpBody held={body.held} profile={body.view.ctx.profile} deps={body.deps} />
        </Suspense>
      );
  }
}

/** The sprint's name and dates, above the sprint widgets' body. */
function SprintLine({ view, sprint }: { view: WidgetView; sprint: number }) {
  const col = view.ctx.model.columns[sprint];
  const range = col && (col.start || col.finish) ? [col.start, col.finish].map((d) => isoDay(d, '?')).join(' to ') : '';
  const done = col && isFinished(col, view.ctx.asOf) ? ' (finished)' : '';
  return (
    <p className="aw-sprint">
      <span className="aw-sprint-name">{`${col?.name ?? ''}${done}`}</span>
      {range && <span className="aw-sprint-range">{range}</span>}
    </p>
  );
}

/** The Sprint view's summary bar, its items named after the level it counts. */
function SprintSummary({ view, summary }: { view: WidgetView; summary: Summary }) {
  const level = view.pointedLevel;
  const noun = level === null ? undefined : (n: number): string => levelNoun(view.ctx.profile, level, n);
  return <SummaryBar summary={summary} usePoints={view.usePoints} noun={noun} />;
}

/**
 * The Sprint view's burndown. Fixed size: the plot takes what the title, sprint line, legend, status
 * line and footer leave. A first guess, then smaller while the chart overflows its box (a legend in
 * two rows, a long status line): the history answers are shared, so drawing again sends no request.
 */
function BurndownChart({
  view,
  sprint,
  deps,
  cols,
  rows,
}: {
  view: WidgetView;
  sprint: number;
  deps: RenderDeps;
  cols: number;
  rows: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const guess = Math.max(MIN_PLOT_PX, spanPx(rows) - RESERVED_PX);
  /** The plot height, with the size it was taken for: another size starts from its guess again. */
  const [fit, setFit] = useState<{ for: string; height: number } | null>(null);
  const sizeKey = `${cols}x${rows}`;
  const height = fit?.for === sizeKey ? fit.height : guess;
  const [width, setWidth] = useState(() => spanPx(cols) - 24);
  useLayoutEffect(() => {
    const el = host.current;
    if (el?.clientWidth) setWidth(Math.max(120, el.clientWidth));
  }, [cols]);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const shrink = (): void => {
      const over = el.scrollHeight - el.clientHeight;
      if (over > 0 && height > MIN_PLOT_PX) setFit({ for: sizeKey, height: Math.max(MIN_PLOT_PX, height - over) });
    };
    shrink();
    // The history comes in later: the chart's lines and legend change the content.
    const obs = new MutationObserver(shrink);
    obs.observe(el, { childList: true, subtree: true });
    return () => obs.disconnect();
  }, [height, sizeKey]);
  const ctx = useMemo(
    (): PaceContext => ({
      view: view.ctx,
      sprint,
      usePoints: view.usePoints,
      visible: () => true,
      selectSprint: () => undefined,
      actions: { select: (id) => id !== null && deps.openItem(id), openItem: deps.openItem },
      history: deps.history,
      headless: { width, workingOnly: false, overlays: [], height },
    }),
    [view, sprint, deps, width, height],
  );
  return (
    <div ref={host} className="aw-chart burndown">
      <Suspense fallback={null}>
        <BurndownView ctx={ctx} />
      </Suspense>
    </div>
  );
}

export interface WidgetStage {
  show(screen: WidgetScreen): void;
}

/** The page's one React root: `root` takes the frame's size (`data-cols`, `data-rows`), the dashboard's cells. */
export function mountWidget(root: HTMLElement): WidgetStage {
  root.className = 'widget adomap-widget';
  const react = createRoot(root);
  return {
    show(screen) {
      root.dataset.cols = String(screen.size.columnSpan);
      root.dataset.rows = String(screen.size.rowSpan);
      react.render(<WidgetPage screen={screen} />);
    },
  };
}
