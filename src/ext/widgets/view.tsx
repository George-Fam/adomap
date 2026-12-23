import { FluentProvider } from '@fluentui/react-components';
import { StrictMode, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { unitWhy } from '../../domain/pace/teamUnit';
import type { BurndownUnit } from '../../domain/pace/unit';
import type { Summary } from '../../domain/sprintReview';
import { isFinished } from '../../domain/sprints';
import '../../styles/fluent.css';
import { createPart, usePart } from '../../views/app/part';
import { useFluentTheme, useThemeVariables } from '../../views/shared/theme';
import { isoDay } from '../../views/shared/format';
import type { PaceContext } from '../../views/sprint/pace/types';
import { summaryWhy } from '../../views/sprint/summaryBar';
import { SummaryBar } from '../../views/sprint/summaryBarView';
import type { Profile } from '../../api/generated/Profile';
import type { HeldUp as HeldUpData, WidgetView } from './model';
import { MIN_PLOT_PX, RESERVED_PX, spanPx, type RenderDeps, type WidgetBody } from './render';
import type { WidgetConfig } from './settings';

// In files of their own, so a widget without Fluent controls does not load them. Not with React.lazy: after a Suspense
// fallback React holds the content back for up to 300 ms.
const heldUpPart = createPart(() => import('./heldup').then((m) => m.HeldUpBody));
const burndownPart = createPart(() => import('../../views/sprint/pace/burndown').then((m) => m.BurndownView));

function PartFailed() {
  return (
    <p className="aw-message aw-error" role="alert">
      Could not load this widget.
    </p>
  );
}

function HeldUp(props: { held: HeldUpData; profile: Profile; deps: RenderDeps }) {
  const { value: Body, failed } = usePart(heldUpPart);
  if (failed) return <PartFailed />;
  return Body ? <Body {...props} /> : null;
}

export interface WidgetScreen {
  name: string;
  size: { columnSpan: number; rowSpan: number };
  body: WidgetBody;
  foot: string;
  warnings: string;
}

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
          <SprintLine view={body.view} sprint={body.sprint} unit={body.view.unit} />
          <SprintSummary view={body.view} summary={body.summary} />
        </>
      );
    case 'burndown':
      return (
        <>
          <SprintLine view={body.view} sprint={body.sprint} unit={body.unit ?? body.view.unit} />
          <BurndownChart
            view={body.view}
            sprint={body.sprint}
            unit={body.unit}
            deps={body.deps}
            cols={cols}
            rows={rows}
          />
        </>
      );
    case 'heldup':
      return <HeldUp held={body.held} profile={body.view.ctx.profile} deps={body.deps} />;
  }
}

function SprintLine({ view, sprint, unit }: { view: WidgetView; sprint: number; unit: BurndownUnit }) {
  const col = view.ctx.model.columns[sprint];
  const range = col && (col.start || col.finish) ? [col.start, col.finish].map((d) => isoDay(d, '?')).join(' to ') : '';
  const { units } = view.ctx;
  const why = unit === view.unit ? units && unitWhy(units) : 'Chosen in widget settings';
  const name = unit === 'points' ? 'Points' : 'Count';
  const full = why ? `${name}. ${why}` : name;
  // The line is short and the tooltip has it all: start with what decided the unit.
  const text = full.replace(/\. Automatic: (.)/, (_, first: string) => `. ${first.toUpperCase()}`);
  const done = col && isFinished(col, view.ctx.asOf) ? ' (finished)' : '';
  return (
    <p className="aw-sprint">
      <span className="aw-sprint-name">{`${col?.name ?? ''}${done}`}</span>
      {range && <span className="aw-sprint-range">{range}</span>}
      <span className="aw-sprint-unit" title={full}>
        {text}
      </span>
    </p>
  );
}

function SprintSummary({ view, summary }: { view: WidgetView; summary: Summary }) {
  const { ctx, unit } = view;
  return <SummaryBar summary={summary} usePoints={unit === 'points'} why={summaryWhy(ctx, ctx.model.cardLevel)} />;
}

// Starts from an estimated plot height and shrinks if a wrapped legend or status line overflows the fixed widget box.
function BurndownChart({
  view,
  sprint,
  unit,
  deps,
  cols,
  rows,
}: {
  view: WidgetView;
  sprint: number;
  unit: WidgetConfig['unit'];
  deps: RenderDeps;
  cols: number;
  rows: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const guess = Math.max(MIN_PLOT_PX, spanPx(rows) - RESERVED_PX);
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
      headless: { width, workingOnly: false, overlays: [], height, unit },
    }),
    [view, sprint, unit, deps, width, height],
  );
  const { value: View, failed } = usePart(burndownPart);
  return (
    <div ref={host} className="aw-chart burndown">
      {failed ? <PartFailed /> : View && <View ctx={ctx} />}
    </div>
  );
}

export interface WidgetStage {
  show(screen: WidgetScreen): void;
}

export function mountWidget(root: HTMLElement): WidgetStage {
  root.className = 'widget adomap-widget';
  const react = createRoot(root);
  return {
    show(screen) {
      root.dataset.cols = String(screen.size.columnSpan);
      root.dataset.rows = String(screen.size.rowSpan);
      react.render(
        <StrictMode>
          <WidgetPage screen={screen} />
        </StrictMode>,
      );
    },
  };
}
