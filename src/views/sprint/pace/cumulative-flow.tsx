import { scaleLinear } from 'd3-scale';
import { useCallback, useEffect, useMemo, useState } from 'react';
import '../../../styles/burndown.css';
import type { HistorySnapshot } from '../../../api/generated/HistorySnapshot';
import { burndownDays, burndownPlan } from '../../../domain/pace/burndown';
import {
  cumulativeFlowSeries,
  FLOW_CATEGORIES,
  flowTotal,
  type FlowCategory,
  type FlowPoint,
} from '../../../domain/pace/cumulativeFlow';
import { countsIn } from '../../../domain/pace/input';
import { formatNumber, linearScale } from '../../shared/chart/layout';
import { AxisLeft } from '../../shared/chart/axes';
import { Chart, type Plot } from '../../shared/chart/frame';
import { Line, StackedArea, type Point as XY } from '../../shared/chart/marks';
import { tipProps } from '../../shared/chart/tooltip';
import { DayAxis, DaysControls, useWorkingOnly } from './day-axis';
import { pointsAt } from './points-note';
import { HistoryLine, Loading, loadSprintHistory, type SprintHistory } from './sprint-history';
import { pointsInput, withWidth, type PaceChart, type PaceContext } from './types';

/** What each category is called, and its colour (the state colours the rest of the app uses). */
const LAYERS: Record<FlowCategory, { label: string; color: string }> = {
  completed: { label: 'Completed', color: 'var(--s-completed)' },
  resolved: { label: 'Resolved', color: 'var(--s-resolved)' },
  in_progress: { label: 'In progress', color: 'var(--s-in_progress)' },
  proposed: { label: 'Not started', color: 'var(--s-proposed)' },
};
/** The shade of a non-working day, as `.burndown-off` (burndown.css) fills it. */
const OFF = 'var(--off-day)';

type Plan = Extract<ReturnType<typeof burndownPlan>, { bounds: unknown }>;

const Note = ({ text }: { text: string }) => <p className="sprint-muted pace-note">{text}</p>;

/** What stands in for the chart before it can draw: the plan's note, or the points being elsewhere. */
function precheck(ctx: PaceContext): { note: string } | { plan: Plan } {
  const plan = burndownPlan(pointsInput(ctx));
  if ('note' in plan) return { note: plan.note.replace('burndown', 'cumulative flow') };
  const at = pointsAt(ctx);
  return at.kind === 'here' ? { plan } : { note: at.note };
}

/**
 * Story points per state category and day over the sprint, stacked, "completed" at the bottom. The
 * history is the burndown's request (answered once for both), the day axis and the "Working days
 * only" choice are the burndown's too. Wide, like the burndown: it is a time axis of up to 60 days.
 */
export const cumulativeFlow: PaceChart = {
  id: 'cumulative-flow',
  title: 'Cumulative flow',
  wide: true,
  points: true,
  hostClass: 'burndown',
  View: CumulativeFlowView,
  // The history loaded first, then one synchronous render (the MCP server's images).
  async image(ctx) {
    const pre = precheck(ctx);
    if ('note' in pre) return () => <Note text={pre.note} />;
    const history = await loadSprintHistory(ctx, pre.plan);
    return (width) => <Body ctx={withWidth(ctx, width)} plan={pre.plan} history={history} />;
  },
};

function CumulativeFlowView({ ctx }: { ctx: PaceContext }) {
  const pre = useMemo(() => precheck(ctx), [ctx]);
  return 'note' in pre ? <Note text={pre.note} /> : <Live ctx={ctx} plan={pre.plan} />;
}

/** In the page: asks for the sprint's history, draws once it is in. */
function Live({ ctx, plan }: { ctx: PaceContext; plan: Plan }) {
  // With the request it answers: another sprint's history is not shown.
  const key = JSON.stringify(plan.request);
  const [loaded, setLoaded] = useState<{ key: string; history: SprintHistory } | null>(null);
  useEffect(() => {
    let dead = false;
    void loadSprintHistory(ctx, plan).then((history) => {
      if (!dead) setLoaded({ key, history });
    });
    return () => {
      dead = true;
    };
  }, [ctx, plan, key]);
  return loaded?.key === key ? <Body ctx={ctx} plan={plan} history={loaded.history} /> : <Loading />;
}

function Body({ ctx, plan, history }: { ctx: PaceContext; plan: Plan; history: SprintHistory }) {
  return (
    <>
      <HistoryLine history={history} />
      {history.snapshots && <Flow ctx={ctx} plan={plan} snaps={history.snapshots} />}
    </>
  );
}

function Flow({ ctx, plan, snaps }: { ctx: PaceContext; plan: Plan; snaps: readonly HistorySnapshot[] }) {
  const { calendar } = ctx.view;
  const only = useWorkingOnly(ctx);
  const m = useMemo(() => flowModel(ctx, plan, snaps, only), [ctx, plan, snaps, only]);
  const { view, points, last, shaded, running, layers, top } = m;
  const draw = useCallback((plot: Plot) => <FlowMarks m={m} plot={plot} />, [m]);
  const split = layers.map((c) => LAYERS[c].label.toLowerCase()).join(', ');
  const summary = view.only
    ? `Story points of the sprint by state category (${split}), stacked, at the start of the sprint's first working day and at the end of each of its ${last} working days.`
    : `Story points of the sprint by state category (${split}), stacked, at its start and at the end of each of its ${last} days${shaded ? '; non-working days are shaded' : ''}.`;
  return (
    <Chart
      width={ctx.headless?.width}
      exportProject={ctx.view.projectName}
      summary={`${summary}${running ? ` The last point is as of now, as ${view.only ? 'the next working day has not started' : 'today is not over'}.` : ''}`}
      height={260}
      // Top of the stack first, as the layers read.
      legend={[
        ...top.map((c) => ({ label: LAYERS[c].label, color: LAYERS[c].color })),
        ...(shaded ? [{ label: 'Non-working day', color: OFF }] : []),
        ...(running ? [{ label: 'So far (dashed edge)', color: 'var(--muted)', kind: 'dashed' as const }] : []),
      ]}
      controls={<DaysControls ctx={ctx} calendar={calendar} switchable={view.switchable} only={view.only} />}
      table={{
        caption: view.only
          ? 'Story points per state category and working day'
          : 'Story points per state category and day',
        columns: ['Day', ...top.map((c) => LAYERS[c].label), 'Total'],
        rows: points.map((p) =>
          p.flow
            ? [rowLabel(p), ...top.map((c) => fmt(p.flow?.[c] ?? 0)), fmt(flowTotal(p.flow))]
            : [rowLabel(p), ...layers.map(() => '–'), '–'],
        ),
      }}
    >
      {draw}
    </Chart>
  );
}

const fmt = formatNumber;
const pts = (n: number): string => `${fmt(n)} pts`;

function rowLabel(p: FlowPoint): string {
  const base = p.off ? `${p.label} (non-working)` : p.folded > 0 ? `${p.label} (+${p.folded} non-working)` : p.label;
  return p.sofar ? `${base} (so far)` : base;
}

/** The series for the chosen days, kept while only the table toggle or the width change. */
function flowModel(ctx: PaceContext, plan: Plan, snaps: readonly HistorySnapshot[], only: boolean) {
  const view = burndownDays(ctx.view.calendar, plan.bounds, only);
  const points = cumulativeFlowSeries(plan, snaps, countsIn(pointsInput(ctx)), view);
  const offDays = view.working.filter((w) => !w).length;
  const reached = points.filter((p) => p.flow !== null);
  // Bottom to top; a category nothing was ever in (no "resolved" state in the process) is left out.
  const layers = FLOW_CATEGORIES.filter((c) => reached.some((p) => (p.flow?.[c] ?? 0) > 0));
  return {
    view,
    points,
    last: points.length - 1,
    shaded: !view.only && offDays > 0 && offDays < view.working.length,
    reached,
    running: reached.some((p) => p.sofar),
    layers,
    top: [...layers].reverse(),
    peak: Math.max(1, ...reached.map((p) => (p.flow ? flowTotal(p.flow) : 0))),
  };
}

function FlowMarks({ m, plot }: { m: ReturnType<typeof flowModel>; plot: Plot }) {
  const { points, last, shaded, reached, layers, top, peak } = m;
  const { width, height, tip } = plot;
  const y = linearScale(peak, height);
  const x = scaleLinear().domain([0, last]).range([0, width]);
  const step = width / last;
  const xs = reached.map((p) => x(p.x));
  const series = layers.map((c) => ({
    color: LAYERS[c].color,
    values: reached.map((p) => p.flow?.[c] ?? 0),
  }));
  // The top edge of each layer, so the layers read in both themes.
  const tops: number[][] = [];
  let acc = reached.map(() => 0);
  for (const k of series) {
    acc = acc.map((v, i) => v + (k.values[i] ?? 0));
    tops.push(acc);
  }
  const edges = series.flatMap((k, n) => {
    const at = (tops[n] ?? []).map((v, i) => ({ x: xs[i] ?? 0, y: y(v) }));
    return at.slice(0, -1).flatMap((a, i) =>
      (k.values[i] ?? 0) > 0 || (k.values[i + 1] ?? 0) > 0
        ? [
            // The segment to a "so far" point is dashed, as in the burndown.
            <Line
              key={`${n}-${i}`}
              points={[a, at[i + 1] as XY]}
              color={k.color}
              width={1.5}
              dashed={reached[i + 1]?.sofar === true}
            />,
          ]
        : [],
    );
  });
  return (
    <>
      {shaded &&
        points.map((p) =>
          p.off ? <rect key={p.x} className="burndown-off" x={x(p.x - 1)} y={0} width={step} height={height} /> : null,
        )}
      <AxisLeft scale={y} width={width} unit="pts" />
      <DayAxis x={x} full={height} points={points} step={step} />
      <StackedArea xs={xs} series={series} y={y} />
      {edges}
      {/* One focusable column per reached point, over the plot. */}
      {reached.map((p) => {
        const f = p.flow;
        if (!f) return null;
        const x0 = Math.max(0, x(p.x) - step / 2);
        const x1 = Math.min(width, x(p.x) + step / 2);
        return (
          <rect
            key={p.x}
            className="burndown-hit"
            x={x0}
            y={0}
            width={x1 - x0}
            height={height}
            style={{ cursor: 'default' }}
            {...tipProps(
              tip,
              {
                title: p.title,
                rows: [
                  ...top.map((c) => ({ label: LAYERS[c].label, value: pts(f[c]), color: LAYERS[c].color })),
                  { label: 'Total', value: pts(flowTotal(f)) },
                ],
              },
              {
                label: `${p.title}: ${layers.map((c) => `${fmt(f[c])} ${LAYERS[c].label.toLowerCase()}`).join(', ')} points, ${fmt(flowTotal(f))} in all.`,
              },
            )}
          />
        );
      })}
    </>
  );
}
