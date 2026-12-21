import { useEffect, useMemo, useState } from 'preact/hooks';
import { isAppError } from '../../../api/client';
import {
  day,
  forecastEnd,
  forecastFrom,
  forecastItem,
  forecastNow,
  forecastOutcome,
  forecastPlan,
  forecastPrecheck,
  forecastSentence,
  lastDay,
  type ItemScope,
  type Forecast as Drawn,
} from '../../../domain/pace/forecast';
import type { PaceInput } from '../../../domain/pace/input';
import type { FutureSprint } from '../../../domain/pace/monteCarlo';
import { formatNumber, linearScale, timeScale } from '../../shared/chart/layout';
import { AxisBottom, AxisLeft } from '../../shared/chart/ui/axes';
import { Chart, mountView } from '../../shared/chart/ui/frame';
import { Area, Dot, Line, VRule } from '../../shared/chart/ui/marks';
import { tipProps, type Tip } from '../../shared/chart/ui/tooltip';
import { pointsAt } from './points-note';
import { pointsInput, withWidth, type PaceChart, type PaceContext } from './types';

/** Past this many forecast sprints the median line has no per-sprint markers. */
const MAX_MARKED = 16;

const REMAINING = 'var(--accent)';
const FORECAST = 'var(--forecast)';
const RULE = 'var(--muted)';

const Note = ({ text }: { text: string }) => <p class="sprint-muted pace-note">{text}</p>;

type Plan = ReturnType<typeof forecastPlan>;
/** What the chart draws once the backlog history is in, or the note in its place. */
type Loaded = { note: string } | { d: Drawn };

/** What stands in for the chart before it can ask for the history: the plan's note, or the points being elsewhere. */
function precheck(ctx: PaceContext): { note: string } | { input: PaceInput; plan: Plan } {
  const input = pointsInput(ctx);
  const plan = forecastPlan(input);
  const why = forecastPrecheck(input, plan);
  if (why) return { note: why };
  const at = pointsAt(ctx);
  return at.kind === 'here' ? { input, plan } : { note: at.note };
}

/** The backlog history at the plan's boundaries, then the forecast of the backlog or of `item`. */
async function load(ctx: PaceContext, pre: { input: PaceInput; plan: Plan }, item?: ItemScope): Promise<Loaded> {
  const { input, plan } = pre;
  const result = await ctx.history({ instants: plan.boundaries.map((b) => b.instant), iteration: null });
  if (isAppError(result)) return { note: `Could not load the backlog history: ${result.message}` };
  const d = item ? forecastItem(input, plan, result, item) : forecastFrom(input, plan, result);
  return 'note' in d ? { note: d.note } : { d };
}

/** The forecast chart of the whole backlog, or of one work item's descendants (`item`). */
export function forecastChart(item?: ItemScope): PaceChart {
  return {
    id: 'forecast',
    title: item ? `Forecast: ${item.label}` : 'Full burndown and forecast',
    points: true,
    render: (host, ctx) => mountView(host, <ForecastChart ctx={ctx} item={item} />),
    // Everything loaded first, then one synchronous render (the MCP server's images).
    async image(ctx) {
      const pre = precheck(ctx);
      const loaded = 'note' in pre ? pre : await load(ctx, pre, item);
      return (width) => <Shown ctx={withWidth(ctx, width)} loaded={loaded} />;
    },
  };
}

export const forecast: PaceChart = forecastChart();

/**
 * The forecast in the page: asks for the backlog history, draws once it is in. Another `ctx` or
 * `item` asks again (pass them stable between renders).
 */
export function ForecastChart({ ctx, item }: { ctx: PaceContext; item?: ItemScope }) {
  const pre = useMemo(() => precheck(ctx), [ctx]);
  /** The answer, with what it answers: one for another context or item is not shown. */
  const [loaded, setLoaded] = useState<{ for: unknown[]; l: Loaded } | null>(null);
  useEffect(() => {
    if ('note' in pre) return;
    let alive = true;
    void load(ctx, pre, item).then((l) => {
      if (alive) setLoaded({ for: [pre, item], l });
    });
    return () => {
      alive = false;
    };
  }, [pre, item]);
  const shown = 'note' in pre ? pre : loaded && loaded.for[0] === pre && loaded.for[1] === item ? loaded.l : null;
  return shown ? <Shown ctx={ctx} loaded={shown} /> : <Note text="Loading the backlog history…" />;
}

function Shown({ ctx, loaded }: { ctx: PaceContext; loaded: Loaded }) {
  return 'note' in loaded ? <Note text={loaded.note} /> : <Drawing ctx={ctx} d={loaded.d} />;
}

function Drawing({ ctx, d }: { ctx: PaceContext; d: Drawn }) {
  const { points, sim, future } = d;
  const fmt = formatNumber;
  /** Forecast values in whole points: the simulation's decimals are not information. */
  const pts = (n: number): string => String(Math.round(n));
  const { now, left } = forecastNow(d);
  const horizon = sim ? sim.bands.length - 1 : 0;
  const sprintAt = (k: number): FutureSprint | undefined => future[k - 1];
  const endOf = (k: number): number => forecastEnd(d, k);
  const outcome = (k: number | null): string => forecastOutcome(d, k);

  // The one-line answer, under the chart (beside velocity, the two plots stay aligned).
  const sentence = forecastSentence(d);
  const tipOf = (p: Drawn['points'][number], i: number): Tip => {
    const prev = points[i - 1];
    const rows: Tip['rows'][number][] = [{ label: 'Remaining', value: `${fmt(p.remaining)} pts`, color: REMAINING }];
    if (prev) {
      const delta = p.remaining - prev.remaining;
      rows.push({ label: `Change since ${day(prev.b.at, now)}`, value: `${delta > 0 ? '+' : ''}${fmt(delta)} pts` });
    }
    return { title: `${p.b.label}, ${day(p.b.at, now)}`, rows };
  };
  const tipOfSprint = (k: number): Tip => {
    const f = sprintAt(k);
    const b = sim?.bands[k];
    return {
      title: `End of ${f?.name ?? ''}, ${day(lastDay(endOf(k)), now)}${f?.extrapolated ? ' (extrapolated)' : ''}`,
      rows: [
        { label: 'Remaining, median', value: `${pts(b?.mid ?? 0)} pts`, color: FORECAST },
        { label: 'Likely range', value: `${pts(b?.low ?? 0)} to ${pts(b?.high ?? 0)} pts` },
        { label: 'Runs done by then', value: `${Math.round((sim?.doneBy[k] ?? 0) * 100)}%` },
      ],
    };
  };

  // The whole project with its teams: the past points are the default team's sprint starts.
  const sprintsOf = d.sprintsOf ? ` of ${d.sprintsOf}` : '';
  const historyRows = points.map((p) => [p.b.label, day(p.b.at, now), fmt(p.remaining), '', '']);
  const forecastRows = sim
    ? sim.bands.slice(1).map((b, i) => {
        const k = i + 1;
        const f = sprintAt(k);
        return [
          `End of ${f?.name ?? ''}${f?.extrapolated ? ' (extrapolated)' : ''}`,
          day(lastDay(endOf(k)), now),
          pts(b.mid),
          `${pts(b.low)} to ${pts(b.high)}`,
          `${Math.round((sim.doneBy[k] ?? 0) * 100)}%`,
        ];
      })
    : [];

  return (
    <>
      <Chart
        width={ctx.headless?.width}
        exportProject={ctx.view.projectName}
        summary={
          `Remaining story points of ${d.item ? d.item.label : d.filtered ? 'the backlog with the current filters' : 'the whole backlog'} at the start of each of the last ${points.length - 1} sprints${sprintsOf} and now` +
          (sim ? `, then the forecast: ${sentence}` : `. ${sentence}`)
        }
        height={260}
        margin={{ right: 20 }}
        legend={[
          {
            label:
              (d.item
                ? `Remaining, ${d.item.label}`
                : d.filtered
                  ? 'Remaining, with the current filters'
                  : 'Remaining, whole backlog') + (d.sprintsOf ? `, at ${d.sprintsOf}'s sprint starts` : ''),
            color: REMAINING,
          },
          ...(sim
            ? [
                { label: 'Forecast, median of runs', color: FORECAST, kind: 'dashed' as const },
                { label: 'Likely range (15% to 85% of runs)', color: FORECAST, kind: 'outline' as const },
              ]
            : []),
        ]}
        table={{
          caption: sim
            ? `Remaining story points, then the forecast: the median and the 15% to 85% range of ${sim.runs.toLocaleString('en')} runs over ${sim.sample} sprint velocities`
            : 'Remaining story points',
          columns: ['When', 'Date', 'Remaining pts', 'Likely range pts', 'Runs done'],
          rows: [...historyRows, ...forecastRows],
        }}
      >
        {({ width, height, tip }) => {
          const start = points[0]?.b.at ?? now;
          const end = Math.max(now + 1, endOf(horizon));
          const x = timeScale(new Date(start), new Date(end), width);
          const top = Math.max(1, ...points.map((p) => p.remaining), ...(sim?.bands.map((b) => b.high) ?? []));
          const y = linearScale(top, height);
          // History: area and line through the boundaries.
          const xy = points.map((p) => ({ x: x(p.b.at), y: y(p.remaining) }));
          const ks = sim ? sim.bands.map((_, k) => k) : [];
          const forward = sim !== null && left > 0;
          return (
            <>
              <AxisLeft scale={y} width={width} unit="pts" />
              <AxisBottom scale={x} height={height} />
              <Area points={xy.map((p) => ({ x: p.x, y0: y(0), y1: p.y }))} color={REMAINING} />
              <Line points={xy} color={REMAINING} />
              {/* Forecast: the band, the median, the outcome rules. */}
              {forward && (
                <Area
                  points={ks.map((k) => ({
                    x: x(endOf(k)),
                    y0: y(sim.bands[k]?.low ?? 0),
                    y1: y(sim.bands[k]?.high ?? 0),
                  }))}
                  color={FORECAST}
                  opacity={0.2}
                />
              )}
              {forward && (
                <Line
                  points={ks.map((k) => ({ x: x(endOf(k)), y: y(sim.bands[k]?.mid ?? 0) }))}
                  color={FORECAST}
                  dashed
                />
              )}
              <VRule x={x(now)} height={height} color={RULE} label="now" anchor="middle" />
              {forward && (
                <Outcomes
                  sim={sim}
                  x={(k) => x(endOf(k))}
                  nowX={x(now)}
                  width={width}
                  height={height}
                  tip={tip}
                  outcome={outcome}
                />
              )}
              {forward &&
                horizon <= MAX_MARKED &&
                sim.bands
                  .slice(1)
                  .map((b, i) => (
                    <Dot
                      at={{ x: x(endOf(i + 1)), y: y(b.mid) }}
                      color={FORECAST}
                      r={3}
                      {...tipProps(tip, tipOfSprint(i + 1))}
                    />
                  ))}
              {xy.map((at, i) => {
                const p = points[i] as Drawn['points'][number];
                const sprint = p.b.sprint;
                return (
                  <Dot
                    at={at}
                    color={REMAINING}
                    {...tipProps(
                      tip,
                      tipOf(p, i),
                      sprint === null || d.item
                        ? {}
                        : {
                            onActivate: () => ctx.selectSprint(sprint),
                            label: `${p.b.label}: ${fmt(p.remaining)} points remaining. Open this sprint.`,
                          },
                    )}
                  />
                );
              })}
            </>
          );
        }}
      </Chart>
      <p class="pace-forecast-line">{sentence}</p>
      {[...d.notes, ...d.warnings].map((w) => (
        <Note text={w} />
      ))}
    </>
  );
}

/** The 50% and 85% rules, each with a wider invisible target and its tooltip. */
function Outcomes(props: {
  sim: NonNullable<Drawn['sim']>;
  x: (k: number) => number;
  nowX: number;
  width: number;
  height: number;
  tip: Parameters<typeof tipProps>[0];
  outcome: (k: number | null) => string;
}) {
  const { sim, x, width, height } = props;
  const same = sim.done50 === sim.done85;
  const x50 = sim.done50 === null ? null : x(sim.done50);
  const x85 = sim.done85 === null ? null : x(sim.done85);
  // Labels are about 30 px wide: one label for both rules when they are too close.
  const close = !same && x50 !== null && x85 !== null && x85 - x50 < 24;
  const outcomes: { k: number | null; pct: string; label?: string }[] = [
    { k: same ? null : sim.done50, pct: '50%', label: close ? undefined : '50%' },
    { k: sim.done85, pct: same ? '50% and 85%' : '85%', label: same ? '50% / 85%' : close ? '50-85%' : '85%' },
  ];
  return (
    <>
      {outcomes.map(({ k, pct, label }) => {
        if (k === null) return null;
        const cx = x(k);
        let anchor: 'start' | 'middle' | 'end' = cx > width - 30 ? 'end' : 'middle';
        if (pct === '50%' && x85 !== null && x85 - cx < 44) anchor = 'end';
        else if (cx - props.nowX < 34) anchor = 'start';
        return (
          <VRule
            x={cx}
            height={height}
            color={FORECAST}
            label={label}
            anchor={anchor}
            {...tipProps(props.tip, {
              title: `${pct} likely done by ${props.outcome(k)}`,
              rows: [
                { label: 'Runs done by then', value: `${Math.round((sim.doneBy[k] ?? 0) * 100)}%`, color: FORECAST },
              ],
            })}
          >
            {/* A wider, invisible target, so the thin rule is easy to point at. */}
            <rect x={cx - 6} y={-18} width={12} height={height + 18} fill="transparent" />
          </VRule>
        );
      })}
    </>
  );
}
