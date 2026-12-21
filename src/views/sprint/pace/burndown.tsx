import { Button, Tooltip } from '@fluentui/react-components';
import { DismissRegular, OpenRegular } from '@fluentui/react-icons';
import { scaleLinear, type ScaleLinear } from 'd3-scale';
import { Fragment, useEffect, useMemo, useState } from 'react';
import '../../../styles/burndown.css';
import { isAppError } from '../../../api/client';
import type { HistorySnapshot } from '../../../api/generated/HistorySnapshot';
import {
  burndownDays,
  burndownPlan,
  burndownSeries,
  idealLine,
  burndownTotal as total,
  type BurndownMini as Mini,
  type BurndownPoint as Point,
} from '../../../domain/pace/burndown';
import { perDayFlow, type DayFlow } from '../../../domain/pace/perDay';
import {
  scopeChanged,
  scopeChangeText,
  scopeSentence,
  scopeSeries,
  scopeSums,
  signedPoints,
  type ScopeCard,
  type ScopePoint,
} from '../../../domain/pace/scope';
import { sprintStart, usualFrom, usualPlan, usualSentence, type Usual } from '../../../domain/pace/usual';
import type { PaceInput } from '../../../domain/pace/input';
import { countsIn } from '../../../domain/pace/input';
import { formatNumber, linearScale } from '../../shared/chart/layout';
import { AxisLeft } from '../../shared/chart/axes';
import { Chart, type Plot } from '../../shared/chart/frame';
import type { LegendItem } from '../../shared/chart/legend';
import { Line, StackedArea, type Point as XY } from '../../shared/chart/marks';
import { tipProps, type Tip } from '../../shared/chart/tooltip';
import { DayAxis, DaysControls, useWorkingOnly } from './day-axis';
import type { Overlay } from './overlays';
import { pointsAt } from './points-note';
import { HistoryLine, Loading, loadSprintHistory, type SprintHistory } from './sprint-history';
import { pointsInput, withWidth, type PaceChart, type PaceContext } from './types';

const READY = 'var(--s-proposed)';
const PROGRESS = 'var(--s-in_progress)';
const BLOCKED = 'var(--blocked)';
const IDEAL = 'var(--fg)';
/** The usual sprint's median line, labelled "usual" at its right end; `.burndown-usual*` in burndown.css. */
const USUAL = 'var(--muted)';
/** Points completed and added per day (#101); `.burndown-bar*` in burndown.css. */
const DONE = 'var(--s-completed)';
const ADDED = 'var(--behind)';
/** The sprint's total scope: a step line over the stack, a marker where it changed (#104); `.burndown-scope*`. */
const SCOPE = 'var(--fg)';
/** At most this many cards per kind in a scope marker's tooltip; the day's list has them all. */
const TIP_CARDS = 6;
/** The per-day bars under the burndown: their height, and the gap above them (px). */
const BARS = 72;
const GAP = 22;
/** The shade of a non-working day, as `.burndown-off` (burndown.css) fills it. */
const OFF = 'var(--off-day)';

/** A card title short enough for a tooltip row. */
function clip(title: string): string {
  return title.length > 36 ? `${title.slice(0, 35)}…` : title;
}

type Plan = Extract<ReturnType<typeof burndownPlan>, { bounds: unknown }>;
/** The usual sprint's finished sprints' answers (null: failed), the sprint's own history. */
interface Loaded {
  past: (readonly HistorySnapshot[] | null)[] | null;
  history: SprintHistory | null;
}

const Note = ({ text }: { text: string }) => <p className="sprint-muted pace-note">{text}</p>;

/** What stands in for the chart before it can draw: the plan's note, or the points being elsewhere. */
function precheck(ctx: PaceContext): { note: string } | { plan: Plan; input: PaceInput } {
  const input = pointsInput(ctx);
  const plan = burndownPlan(input);
  if ('note' in plan) return plan;
  const at = pointsAt(ctx);
  return at.kind === 'here' ? { plan, input } : { note: at.note };
}

const pastOf = (res: Awaited<ReturnType<PaceContext['history']>>[]): Loaded['past'] =>
  res.map((r) => (isAppError(r) ? null : r.snapshots));

export const burndown: PaceChart = {
  id: 'sprint-burndown',
  title: 'Sprint burndown',
  wide: true,
  points: true,
  hostClass: 'burndown',
  View: BurndownView,
  // Everything loaded first, then one synchronous render (the MCP server's images).
  async image(ctx) {
    const pre = precheck(ctx);
    if ('note' in pre) return () => <Note text={pre.note} />;
    const sources = usualPlan(pre.input);
    const [past, history] = await Promise.all([
      Promise.all(sources.map((src) => ctx.history(src.plan.request))).then(pastOf),
      loadSprintHistory(ctx, pre.plan),
    ]);
    return (width) => <Body ctx={withWidth(ctx, width)} plan={pre.plan} input={pre.input} loaded={{ past, history }} />;
  },
};

/** The burndown in the page, or in a dashboard widget. */
export function BurndownView({ ctx }: { ctx: PaceContext }) {
  const pre = useMemo(() => precheck(ctx), [ctx]);
  return 'note' in pre ? <Note text={pre.note} /> : <Live ctx={ctx} plan={pre.plan} input={pre.input} />;
}

const NONE: Loaded = { past: null, history: null };

/** In the page: asks for the sprint's history and the usual sprint's at once, draws as they come in. */
function Live({ ctx, plan, input }: { ctx: PaceContext; plan: Plan; input: PaceInput }) {
  // With the requests they answer: answers for another sprint are not shown, those for the same
  // requests stay while asked again (a widget resized, a refresh).
  const usual = useMemo(() => usualPlan(input), [input]);
  const key = JSON.stringify([plan.request, usual.map((src) => src.plan.request)]);
  const [loaded, setLoaded] = useState<{ for: string; l: Loaded } | null>(null);
  useEffect(() => {
    let dead = false;
    const merge = (part: Partial<Loaded>): void =>
      setLoaded((cur) => ({ for: key, l: { ...(cur?.for === key ? cur.l : NONE), ...part } }));
    // Each one the request its own burndown sends, so shared and cached.
    void Promise.all(usual.map((src) => ctx.history(src.plan.request))).then((res) => {
      if (!dead) merge({ past: pastOf(res) });
    });
    void loadSprintHistory(ctx, plan).then((history) => {
      if (!dead) merge({ history });
    });
    return () => {
      dead = true;
    };
  }, [ctx, plan, usual, key]);
  return <Body ctx={ctx} plan={plan} input={input} loaded={loaded?.for === key ? loaded.l : NONE} />;
}

function Body({ ctx, plan, input, loaded }: { ctx: PaceContext; plan: Plan; input: PaceInput; loaded: Loaded }) {
  const { history, past } = loaded;
  if (!history) return <Loading />;
  const line = <HistoryLine history={history} />;
  const snaps = history.snapshots;
  if (!snaps) return line;
  if (snaps.every((x) => x.items.length === 0)) {
    // Every instant holds nothing: a chart would be an empty 0 to 1 plot; then why there is no usual sprint.
    const why = past ? usualFrom(input, usualPlan(input), past, [], false, 0) : null;
    return (
      <>
        {line}
        <p className="burndown-state sprint-muted" role="status">
          No history for this sprint yet.
        </p>
        {why && 'note' in why && <p className="sprint-muted pace-note burndown-usual-line">{why.note}</p>}
      </>
    );
  }
  return (
    <>
      {line}
      <BurndownChart ctx={ctx} plan={plan} input={input} snaps={snaps} past={past} />
    </>
  );
}

/** The overlays on (the image's from `headless`, else the view's) and the way to turn one on or off. */
function useOverlays(ctx: PaceContext): { overlays: ReadonlySet<Overlay>; toggle: (o: Overlay) => void } {
  const { headless, prefs } = ctx;
  const [on, setOn] = useState<ReadonlySet<Overlay>>(() => new Set(prefs?.overlays ?? []));
  return {
    overlays: headless?.overlays ? new Set(headless.overlays) : on,
    toggle: (o) => {
      prefs?.toggleOverlay(o);
      setOn(new Set(prefs?.overlays ?? []));
    },
  };
}

function BurndownChart(props: {
  ctx: PaceContext;
  plan: Plan;
  input: PaceInput;
  snaps: readonly HistorySnapshot[];
  past: Loaded['past'];
}) {
  const { ctx, plan, input, snaps, past } = props;
  const { calendar } = ctx.view;
  const live = useWorkingOnly(ctx);
  const { overlays, toggle: toggleOverlay } = useOverlays(ctx);
  // The day picked for its list; forgotten when the axis or the sprint changes (its days are others).
  const [pickedAt, setPicked] = useState<{ x: number; only: boolean; plan: Plan } | null>(null);
  // The series, kept while only the day picked or the overlays change.
  const { view, points, usual, flow, scope } = useMemo(() => {
    // The switch only when it changes something: some days are working days, some are not.
    const view = burndownDays(calendar, plan.bounds, live);
    const sources = usualPlan(input);
    const base = sprintStart(plan, snaps, input.profile, countsIn(input));
    const counts = countsIn(pointsInput(ctx));
    const points = burndownSeries(plan, snaps, ctx.view.profile, counts, view);
    const usual: Usual | null = past ? usualFrom(input, sources, past, points, view.only, base) : null;
    const flow = perDayFlow(points);
    const scope = scopeSeries(plan, snaps, counts, points);
    return { view, points, usual, flow, scope };
  }, [ctx, calendar, plan, input, snaps, past, live]);
  const { only } = view;
  const picked = pickedAt && pickedAt.only === only && pickedAt.plan === plan ? pickedAt.x : null;

  const fmt = formatNumber;
  const flowAt = new Map(flow.map((d) => [d.x, d]));
  const found = usual && !('note' in usual) ? usual : null;
  const showUsual = overlays.has('usual');
  const showScope = overlays.has('scope');
  const showDays = overlays.has('per_day');
  /** The usual sprint when it is drawn. */
  const band = showUsual ? found : null;
  const below = showDays ? GAP + BARS : 0;
  const last = points.length - 1;
  const offDays = view.working.filter((w) => !w).length;
  const shaded = !only && offDays > 0 && offDays < view.working.length;
  const reached = points.filter((p) => p.remaining !== null);
  const first = points[0];
  // From the first point with data: a mid-sprint import has none before it.
  const { start, at: idealAt } = idealLine(points);
  const ideal = (p: Point): number => idealAt(p) ?? 0;
  const scopeOf = (p: Point): ScopePoint | undefined => scope[p.x];
  const scopeTotal = (p: Point): number => scopeOf(p)?.total ?? 0;
  const peak = Math.max(
    1,
    start,
    ...reached.map(total),
    // A little room above the scope line, so it never runs along the top of the plot.
    ...(showScope ? reached.map((p) => scopeTotal(p) * 1.06) : []),
    ...(band?.band.map((b) => band.start * b.median) ?? []),
  );
  /** The usual sprint at a point, in this sprint's points. */
  const usualAt = (p: Point): { median: number; low: number; high: number } | null => {
    const b = found?.band[p.x];
    // To a tenth, as the table shows numbers, so a share of 27.98 points reads 28.
    const r = (share: number): number => Math.round((found?.start ?? start) * share * 10) / 10;
    return b ? { median: r(b.median), low: r(b.low), high: r(b.high) } : null;
  };

  const pts = (n: number): string => `${fmt(n)} pts`;
  function usualRow(p: Point): Tip['rows'] {
    const u = usualAt(p);
    return u
      ? [
          { label: 'Usual sprint', value: pts(u.median), color: USUAL },
          { label: 'Usual range', value: `${fmt(u.low)}–${fmt(u.high)} pts` },
        ]
      : [];
  }
  const tip = (p: Point): Tip => ({
    title: p.title,
    rows: [
      { label: 'Ready', value: pts(p.remaining?.ready ?? 0), color: READY },
      { label: 'In progress', value: pts(p.remaining?.progress ?? 0), color: PROGRESS },
      { label: 'Blocked or waiting', value: pts(p.remaining?.blocked ?? 0), color: BLOCKED },
      { label: 'Ideal', value: pts(ideal(p)) },
      ...usualRow(p),
      ...(showScope ? [{ label: 'Scope', value: pts(scopeTotal(p)), color: SCOPE }] : []),
    ],
  });
  /** A scope marker's tooltip: what changed the scope that day, card by card. */
  const scopeTip = (p: Point, sp: ScopePoint): Tip => {
    const d = scopeSums(sp);
    const cards = (list: readonly ScopeCard[], value: (c: ScopeCard) => string): Tip['rows'] => [
      ...list.slice(0, TIP_CARDS).map((c) => ({ label: `#${c.id} ${clip(c.title)}`, value: value(c) })),
      ...(list.length > TIP_CARDS ? [{ label: `and ${list.length - TIP_CARDS} more`, value: '' }] : []),
    ];
    return {
      title: p.title,
      rows: [
        { label: 'Scope change', value: scopeChangeText(d) },
        ...(sp.added.length > 0 ? [{ label: 'Added', value: `+${pts(d.added)}`, color: SCOPE }] : []),
        ...cards(sp.added, (c) => `+${pts(c.points)}`),
        ...(sp.removed.length > 0 ? [{ label: 'Removed', value: `−${pts(d.removed)}`, color: SCOPE }] : []),
        ...cards(sp.removed, (c) => `−${pts(c.points)}${c.why === 'moved' ? ' (moved out)' : ' (removed state)'}`),
        ...(sp.reestimated.length > 0
          ? [{ label: 'Re-estimated', value: `${signedPoints(d.reestimated)} pts`, color: SCOPE }]
          : []),
        ...cards(sp.reestimated, (c) => `${signedPoints(c.points)} pts`),
        { label: 'Scope', value: pts(sp.total ?? 0) },
      ],
    };
  };
  const rowLabel = (p: Point): string => {
    const base = p.off ? `${p.label} (non-working)` : p.folded > 0 ? `${p.label} (+${p.folded} non-working)` : p.label;
    return p.sofar ? `${base} (so far)` : base;
  };
  const running = points.some((p) => p.sofar && p.remaining !== null);
  const dayTip = (p: Point, d: DayFlow): Tip => ({
    title: p.title,
    rows: [
      { label: 'Completed', value: pts(d.completed ?? 0), color: DONE },
      { label: 'Added to the sprint', value: pts(d.added ?? 0), color: ADDED },
    ],
  });
  const showDay = (p: Point): void => setPicked({ x: p.x, only, plan });

  const split = 'split into ready, in progress and blocked or waiting';
  const summary = only
    ? `Story points remaining at the start of the sprint's first working day and at the end of each of its ${last} ` +
      `working days, ${split}, against the ideal line down to zero. Non-working days are left out: what changed on ` +
      'one counts at the end of the working day before it, where the next working day starts.'
    : `Story points remaining in the sprint at its start and at the end of each of its ${last} days, ${split}, ` +
      `against the ideal line down to zero${shaded ? ', which goes down on working days only; non-working days are shaded' : ''}.`;
  // The status line above the chart: how this sprint compares with the usual one, or why there is none.
  const line =
    usual === null ? (
      <p className="sprint-muted pace-note burndown-usual-line">Loading the last sprints for the usual pace…</p>
    ) : 'note' in usual ? (
      <p className="sprint-muted pace-note burndown-usual-line">{usual.note}</p>
    ) : usual.status ? (
      <p className={`pace-verdict burndown-usual-line burndown-usual-${usual.status.pace}`}>
        <strong className="chip pace-verdict-label">{usual.status.label}</strong>
        {` ${usual.status.rest}.`}
      </p>
    ) : null;
  const n = found?.curves.length ?? 0;
  const usualSummary = band
    ? ` A grey line shows our usual sprint: the median of the last ${n} finished sprints, each scaled to ` +
      `this sprint's ${only ? 'working days' : 'days'} and to the points at its start.${band.status ? ` ${usualSentence(band.status)}` : ''}`
    : '';
  const scopeLine = scopeSentence(scope);
  const scopeSummary = !showScope
    ? ''
    : ' A step line shows the total scope of the sprint (open and completed points); a marker shows each day it changed: ' +
      `cards added, removed (moved out or set to a removed state) or re-estimated.${scopeLine ? ` ${scopeLine}` : ''}`;
  const barsSummary = !showDays
    ? ''
    : ' Under it, one bar per day shows the story points completed that day, upward, and the points of the cards ' +
      'added to the sprint, downward.';
  const overlayEntries = (): LegendItem[] => {
    const entries: [Overlay, LegendItem][] = [
      ...(found
        ? [
            [
              'usual',
              { label: `Usual sprint (median of last ${n})`, color: USUAL, kind: 'dotted', group: 'Overlays' },
            ] as [Overlay, LegendItem],
          ]
        : []),
      ['scope', { label: 'Scope', color: SCOPE, kind: 'line', group: 'Overlays' }],
      ['per_day', { label: 'Per day', color: DONE, group: 'Overlays' }],
    ];
    return entries
      .filter(([key]) => !ctx.headless || (key !== 'per_day' && overlays.has(key)))
      .map(([key, item]) =>
        ctx.headless ? item : { ...item, toggle: { on: overlays.has(key), onToggle: () => toggleOverlay(key), key } },
      );
  };

  /** The per-day bars, `BARS` px tall from `top`: completed above the zero line, added below it. */
  const days = (o: { x: ScaleLinear<number, number>; step: number; width: number; top: number; plot: Plot }) => {
    const { x, step, top } = o;
    const most = (k: 'completed' | 'added'): number => Math.max(0, ...flow.map((d) => d[k] ?? 0));
    const up = most('completed');
    const down = most('added');
    // Room for the values over and under the bars when the days are wide enough to show them.
    const label = step >= 26;
    const pad = label ? 11 : 0;
    const yb = scaleLinear()
      .domain([-down, up > 0 || down > 0 ? up : 1])
      .range([top + BARS - (down > 0 ? pad : 0), top + (up > 0 ? pad : 0)]);
    const zero = yb(0);
    const bw = Math.max(2, Math.min(28, step * 0.62));
    const bar = (d: DayFlow, v: number, kind: 'completed' | 'added') => {
      if (v <= 0) return null;
      const mid = x(d.x) - step / 2;
      const y0 = kind === 'completed' ? yb(v) : zero;
      const h0 = Math.abs(yb(v * (kind === 'completed' ? 1 : -1)) - zero);
      const color = kind === 'completed' ? DONE : ADDED;
      return (
        <Fragment key={kind}>
          <rect
            className={`burndown-bar burndown-bar-${kind}${d.sofar ? ' burndown-bar-sofar' : ''}`}
            x={mid - bw / 2}
            y={y0}
            width={bw}
            height={Math.max(1, h0)}
            rx={Math.min(2, bw / 4)}
            fill={color}
            stroke={color}
          />
          {label && (
            <text
              className="chart-tick burndown-bar-value"
              x={mid}
              y={kind === 'completed' ? y0 - 3 : y0 + h0 + 10}
              textAnchor="middle"
            >
              {fmt(v)}
            </text>
          )}
        </Fragment>
      );
    };
    return (
      <>
        {/* The unit; the values at the ends of the scale when the bars carry none; the zero line across. */}
        <text className="chart-unit" x={0} y={top - 6} textAnchor="start">
          pts per day
        </text>
        {!label &&
          (
            [
              [up, yb(up), '0.7em'],
              [down, yb(-down), '0em'],
            ] as const
          ).map(([v, at, dy]) =>
            v > 0 ? (
              <text key={dy} className="chart-tick" x={-8} y={at} dy={dy} textAnchor="end">
                {fmt(v)}
              </text>
            ) : null,
          )}
        <line className="chart-axis-line" x1={0} x2={o.width} y1={zero} y2={zero} />
        {flow.map((d) => {
          const p = points[d.x];
          if (!p || d.completed === null) return null;
          const can = p.events !== null;
          return (
            <Fragment key={d.x}>
              {picked === d.x && (
                <rect className="burndown-bar-pick" x={x(d.x - 1)} y={top} width={step} height={BARS} />
              )}
              {bar(d, d.completed, 'completed')}
              {bar(d, d.added ?? 0, 'added')}
              {/* One focusable column per day, over the bars. */}
              <rect
                className="burndown-hit burndown-bar-hit"
                x={x(d.x - 1)}
                y={top}
                width={step}
                height={BARS}
                {...tipProps(o.plot.tip, dayTip(p, d), {
                  onActivate: can ? () => showDay(p) : undefined,
                  label: `${p.title}: ${fmt(d.completed)} points completed, ${fmt(d.added ?? 0)} points added.${can ? ' List what changed.' : ''}`,
                })}
              />
            </Fragment>
          );
        })}
      </>
    );
  };

  const draw = (plot: Plot) => {
    const { width, height: full } = plot;
    // The burndown on top, the per-day bars under it; the time axis under both.
    const height = full - below;
    const y = linearScale(peak, height);
    const x = scaleLinear().domain([0, last]).range([0, width]);
    const step = width / last;
    const xs = reached.map((p) => x(p.x));
    const series = [
      { color: READY, values: reached.map((p) => p.remaining?.ready ?? 0) },
      { color: PROGRESS, values: reached.map((p) => p.remaining?.progress ?? 0) },
      { color: BLOCKED, values: reached.map((p) => p.remaining?.blocked ?? 0) },
    ];
    // The top edge of each layer, so the layers read in both themes; only where the layer has points.
    let acc = reached.map(() => 0);
    const edges = series.flatMap((k) => {
      acc = acc.map((v, i) => v + (k.values[i] ?? 0));
      const top = acc.map((v, i) => ({ x: xs[i] ?? 0, y: y(v) }));
      return top.slice(0, -1).flatMap((a, i) =>
        (k.values[i] ?? 0) > 0 || (k.values[i + 1] ?? 0) > 0
          ? [
              // The segment to a "so far" point is dashed, as the running sprint is in the velocity chart.
              <Line
                key={`${k.color}-${i}`}
                points={[a, top[i + 1] as XY]}
                color={k.color}
                width={1.5}
                dashed={reached[i + 1]?.sofar === true}
              />,
            ]
          : [],
      );
    });
    const end = points.at(-1);
    return (
      <>
        {/* Behind everything: one light band per non-working day. */}
        {shaded &&
          points.map((p) =>
            !p.off ? null : (
              <Fragment key={p.x}>
                <rect className="burndown-off" x={x(p.x - 1)} y={0} width={step} height={height} />
                {showDays && (
                  <rect className="burndown-off" x={x(p.x - 1)} y={height + GAP} width={step} height={BARS} />
                )}
              </Fragment>
            ),
          )}
        <AxisLeft scale={y} width={width} unit="pts" />
        <DayAxis x={x} full={full} points={points} step={step} />
        <StackedArea xs={xs} series={series} y={y} />
        {/* The usual sprint's median over the layers, under their own edges, "usual" at its right end. */}
        {band && (
          <Line
            points={points.map((p) => ({ x: x(p.x), y: y(usualAt(p)?.median ?? 0) }))}
            color={USUAL}
            width={2}
            className="burndown-usual-median"
          />
        )}
        {band && end && (
          <text
            className="chart-value burndown-usual-label"
            x={width - 2}
            y={y(usualAt(end)?.median ?? 0) - 6}
            textAnchor="end"
          >
            usual
          </text>
        )}
        {edges}
        {/* Flat over non-working days (all days), straight over working days (working days only). */}
        <Line
          points={points.filter((p) => idealAt(p) !== null).map((p) => ({ x: x(p.x), y: y(ideal(p)) }))}
          color={IDEAL}
          dashed
          width={1.25}
        />
        {/* The total scope over the stack: flat through a day, a step at its end where it changed. */}
        {showScope &&
          reached.slice(0, -1).map((a, i) => {
            const b = reached[i + 1] as Point;
            const ya = y(scopeTotal(a));
            return (
              <Line
                key={a.x}
                points={[
                  { x: x(a.x), y: ya },
                  { x: x(b.x), y: ya },
                  { x: x(b.x), y: y(scopeTotal(b)) },
                ]}
                color={SCOPE}
                width={1.75}
                dashed={b.sofar}
                className="burndown-scope"
              />
            );
          })}
        {/* Only the start: a short tick, so the legend's "Scope" is on the chart. */}
        {showScope && reached.length === 1 && first && (
          <Line
            points={[
              { x: 0, y: y(scopeTotal(first)) },
              { x: Math.min(width, step / 3), y: y(scopeTotal(first)) },
            ]}
            color={SCOPE}
            width={1.75}
          />
        )}
        {picked !== null && <line className="burndown-pick" x1={x(picked)} x2={x(picked)} y1={0} y2={height} />}
        {/* One focusable column per reached point, over the plot. */}
        {reached.map((p) => {
          const x0 = Math.max(0, x(p.x) - step / 2);
          const x1 = Math.min(width, x(p.x) + step / 2);
          const can = p.events !== null;
          const r0 = p.remaining;
          return (
            <rect
              key={p.x}
              className="burndown-hit"
              x={x0}
              y={0}
              width={x1 - x0}
              height={height}
              style={can ? undefined : { cursor: 'default' }}
              {...tipProps(plot.tip, tip(p), {
                onActivate: can ? () => showDay(p) : undefined,
                label: `${p.title}: ${fmt(r0?.ready ?? 0)} ready, ${fmt(r0?.progress ?? 0)} in progress, ${fmt(r0?.blocked ?? 0)} blocked or waiting points remaining.${can ? ' List what changed.' : ''}`,
              })}
            />
          );
        })}
        {/* A marker where the scope changed, over the columns, with what changed in its tooltip. */}
        {reached.map((p) => {
          const sp = scopeOf(p);
          if (!showScope || !sp || p.x === 0 || !scopeChanged(sp)) return null;
          const cx = x(p.x);
          const cy = y(scopeTotal(p));
          const r = 4.5;
          return (
            <path
              key={p.x}
              className="burndown-scope-mark"
              d={`M${cx},${cy - r}L${cx + r},${cy}L${cx},${cy + r}L${cx - r},${cy}Z`}
              fill={SCOPE}
              {...tipProps(plot.tip, scopeTip(p, sp), {
                onActivate: p.events !== null ? () => showDay(p) : undefined,
                label: `${p.title}: scope ${scopeChangeText(scopeSums(sp))}, ${fmt(sp.total ?? 0)} points in the sprint.${p.events !== null ? ' List what changed.' : ''}`,
              })}
            />
          );
        })}
        {showDays && days({ x, step, width, top: height + GAP, plot })}
      </>
    );
  };

  const pickedPoint = picked === null ? undefined : points.find((p) => p.x === picked);
  return (
    <>
      {line}
      <Chart
        width={ctx.headless?.width}
        exportProject={ctx.view.projectName}
        summary={`${summary}${usualSummary}${scopeSummary}${barsSummary}${running ? ` The last point is as of now, as ${only ? 'the next working day has not started' : 'today is not over'}.` : ''} Select a day to list what was completed, added, removed, re-estimated or became blocked or waiting.`}
        height={(ctx.headless?.height ?? 260) + below}
        // In rows, so ten entries stay readable: the stack and the day marks, the lines over it, the bars under it.
        legend={[
          { label: 'Ready', color: READY },
          { label: 'In progress', color: PROGRESS },
          { label: 'Blocked or waiting', color: BLOCKED },
          ...(shaded ? [{ label: 'Non-working day', color: OFF }] : []),
          ...(running ? [{ label: 'So far (dashed edge)', color: 'var(--muted)', kind: 'dashed' as const }] : []),
          { label: 'Ideal', color: IDEAL, kind: 'dashed' },
          // The overlays are buttons, off until asked for; an image has no buttons, only the ones drawn.
          ...overlayEntries(),
          ...(showDays
            ? [
                { label: 'Completed', color: DONE, group: 'Per day' },
                { label: 'Added', color: ADDED, group: 'Per day' },
              ]
            : []),
        ]}
        controls={<DaysControls ctx={ctx} calendar={calendar} switchable={view.switchable} only={only} />}
        table={{
          caption: only ? 'Story points remaining per working day' : 'Story points remaining per day',
          columns: [
            'Day',
            'Ready',
            'In progress',
            'Blocked or waiting',
            'Remaining',
            'Ideal',
            ...(found ? ['Usual', 'Usual range'] : []),
            'Scope',
            'Scope change',
            'Completed',
            'Added',
          ],
          rows: points.map((p) => {
            const u = usualAt(p);
            const usualCells = u ? [fmt(u.median), `${fmt(u.low)}–${fmt(u.high)}`] : [];
            const d = flowAt.get(p.x);
            const dayCells = d && d.completed !== null ? [fmt(d.completed), fmt(d.added ?? 0)] : ['–', '–'];
            const sp = scopeOf(p);
            const scopeCells =
              sp && sp.total !== null ? [fmt(sp.total), p.x === 0 ? '–' : scopeChangeText(scopeSums(sp))] : ['–', '–'];
            const r = p.remaining;
            return [
              rowLabel(p),
              ...(r
                ? [fmt(r.ready), fmt(r.progress), fmt(r.blocked), fmt(total(p)), fmt(ideal(p))]
                : ['–', '–', '–', '–']),
              ...(r ? [] : [idealAt(p) === null ? '–' : fmt(ideal(p))]),
              ...usualCells,
              ...scopeCells,
              ...dayCells,
            ];
          }),
        }}
      >
        {draw}
      </Chart>
      {pickedPoint && (
        <DayList ctx={ctx} p={pickedPoint} scope={scopeOf(pickedPoint)} onClose={() => setPicked(null)} />
      )}
    </>
  );
}

/** The list of what changed on the picked day, under the chart. */
function DayList(props: { ctx: PaceContext; p: Point; scope: ScopePoint | undefined; onClose: () => void }) {
  const { ctx, p, scope } = props;
  const pts = (n: number): string => `${formatNumber(n)} pts`;
  const ev = p.events;
  const group = (title: string, list: readonly Mini[], value = (m: Mini): string => pts(m.points)) =>
    list.length === 0 ? null : (
      <div className="burndown-day-group" key={title}>
        <h5>{`${title} (${list.length})`}</h5>
        <ul className="burndown-day-list">
          {list.map((m) => (
            <li className="burndown-day-item" key={m.id}>
              <button
                type="button"
                className="burndown-card"
                title="Select this card"
                onClick={() => ctx.actions.select(m.id)}
              >
                <span className="burndown-card-id">{`#${m.id}`}</span>
                <span className="burndown-card-title">{m.title}</span>
                <span className="burndown-card-pts">{value(m)}</span>
              </button>
              <Tooltip content="Open on the server" relationship="description">
                <Button
                  size="small"
                  appearance="subtle"
                  className="burndown-open"
                  icon={<OpenRegular />}
                  iconPosition="after"
                  onClick={() => ctx.actions.openItem(m.id)}
                >
                  Open
                </Button>
              </Tooltip>
            </li>
          ))}
        </ul>
      </div>
    );
  const groups = [
    group('Completed', ev?.completed ?? []),
    group('Added to the sprint', ev?.added ?? []),
    group('Became blocked or waiting', ev?.blocked ?? []),
    group(
      'Removed from the sprint',
      scope?.removed ?? [],
      (m) => `−${pts(m.points)}${(m as ScopeCard).why === 'moved' ? ' (moved out)' : ' (removed state)'}`,
    ),
    group('Re-estimated', scope?.reestimated ?? [], (m) => `${signedPoints(m.points)} pts`),
  ].filter((g) => g !== null);
  const span = p.folded > 0 ? 'these days' : 'this day';
  return (
    <div className="burndown-day" role="region" aria-label={`Changes on ${p.label}`}>
      <p className="burndown-day-head">
        {p.title}
        <Tooltip content="Close the list" relationship="label">
          <Button
            size="small"
            appearance="subtle"
            className="burndown-day-close"
            icon={<DismissRegular />}
            onClick={props.onClose}
          />
        </Tooltip>
      </p>
      {groups.length > 0 ? (
        groups
      ) : (
        <p className="sprint-muted pace-note">{`Nothing completed, added, removed, re-estimated or newly blocked or waiting ${span}.`}</p>
      )}
    </div>
  );
}
