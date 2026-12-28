import { useCallback, useEffect, useMemo, useState } from 'react';
import { isAppError } from '../../../api/client';
import {
  day,
  forecastEnd,
  forecastFrom,
  forecastItem,
  forecastOf,
  forecastNow,
  forecastOutcome,
  forecastPlan,
  forecastPrecheck,
  forecastSentence,
  lastDay,
  NO_PAST_NOTE,
  type ItemScope,
  type Forecast as Drawn,
} from '../../../domain/pace/forecast';
import type { PaceInput } from '../../../domain/pace/input';
import type { FutureSprint } from '../../../domain/pace/monteCarlo';
import { leftOutShort, unitOfTeam } from '../../../domain/pace/teamUnit';
import { unitWords } from '../../../domain/pace/unit';
import { formatNumber, linearScale, timeScale } from '../../shared/chart/layout';
import { AxisBottom, AxisLeft } from '../../shared/chart/axes';
import { Chart, type Plot } from '../../shared/chart/frame';
import { Area, Dot, Line, VRule } from '../../shared/chart/marks';
import { tipProps, type Tip } from '../../shared/chart/tooltip';
import { Cautions, AboutChart } from './how';
import { UnitLine, UnitNote } from './unit-line';
import { countedPace, withWidth, type PaceChart, type PaceContext } from './types';

const MAX_MARKED = 16;

const REMAINING = 'var(--accent)';
const FORECAST = 'var(--forecast)';
const RULE = 'var(--muted)';

const Note = ({ text }: { text: string }) => <p className="sprint-muted pace-note">{text}</p>;

type Plan = ReturnType<typeof forecastPlan>;
type Loaded = { note: string } | { d: Drawn; cautions: string[] };

function precheck(ctx: PaceContext): { note: string } | { input: PaceInput; plan: Plan } {
  const input = countedPace(ctx);
  const plan = forecastPlan(input);
  const why = forecastPrecheck(plan);
  return why ? { note: why } : { input, plan };
}

// The numbers of the chart on their own, for the report's first page.
export async function loadForecast(ctx: PaceContext, item?: ItemScope): Promise<Loaded> {
  const pre = precheck(ctx);
  return 'note' in pre ? pre : load(ctx, pre, item);
}

async function load(ctx: PaceContext, pre: { input: PaceInput; plan: Plan }, item?: ItemScope): Promise<Loaded> {
  const { input, plan } = pre;
  const result = await ctx.history({ instants: plan.boundaries.map((b) => b.instant), iteration: null });
  if (isAppError(result)) return { note: `Could not load backlog history (${result.message}). Refresh to try again.` };
  const d = item ? forecastItem(input, plan, result, item) : forecastFrom(input, plan, result);
  return 'note' in d ? { note: d.note } : { d, cautions: cautionsOf(input, d) };
}

// In a few words, what changes how far the dates can be trusted. The notes of the forecast have the detail.
function cautionsOf({ units }: PaceInput, d: Drawn): string[] {
  const teams = d.teams ?? [];
  const borrowers = d.borrowers ?? [];
  const inItems = teams.filter((t) => units && t.unit !== unitOfTeam(units, t.team));
  return [
    ...(d.notes.includes(NO_PAST_NOTE) ? ['No backlog sizes for past sprints'] : []),
    ...(borrowers.length > 0 ? [`No pace of its own: ${borrowers.join(', ')}`] : []),
    ...(new Set(teams.map((t) => t.unit)).size > 1 ? ['Mixed units across teams'] : []),
    ...(inItems.length > 0 ? [`Counted by item: ${inItems.map((t) => t.team).join(', ')}`] : []),
    ...(d.leftOut > 0 ? [leftOutShort(d.leftOut)] : []),
  ];
}

// The dates alone, or the whole sentence when there are none to give.
function likelyDone(d: Drawn): string {
  const { done50, done85 } = d.sim ?? { done50: null, done85: null };
  if (done50 === null || done85 === null) return forecastSentence(d);
  return `50% chance by ${forecastOutcome(d, done50)}, 85% by ${forecastOutcome(d, done85)}`;
}

// The forecast of the chart without its past, so without a request: from the items on the page and finished sprints.
export function forecastToday(ctx: PaceContext): { text: string; filtered: boolean; cautions: string[] } | null {
  const pre = precheck(ctx);
  if ('note' in pre) return null;
  const items = [...ctx.view.byId.values()].map(
    ({ id, title, item_type, state, state_category, points, iteration, parent, blocked_flag }) => ({
      id,
      title,
      item_type,
      state,
      state_category,
      points,
      iteration,
      parent,
      blocked_flag,
    }),
  );
  const d = forecastOf(pre.input, pre.plan, items);
  if ('note' in d || !d.sim) return null;
  return { text: likelyDone(d), filtered: d.filtered, cautions: cautionsOf(pre.input, d) };
}

export function forecastChart(item?: ItemScope): PaceChart {
  return {
    id: 'forecast',
    title: item ? `Forecast: ${item.label}` : 'Full burndown and forecast',
    View: item ? ({ ctx }) => <ForecastView ctx={ctx} item={item} /> : ForecastView,
    // Everything loaded first, then one synchronous render (the MCP server's images).
    async image(ctx) {
      const loaded = await loadForecast(ctx, item);
      return (width) => <Shown ctx={withWidth(ctx, width)} loaded={loaded} />;
    },
  };
}

export const forecast: PaceChart = forecastChart();

// Pass stable ctx and item references; changing either triggers a new history fetch.
export function ForecastView({ ctx, item }: { ctx: PaceContext; item?: ItemScope }) {
  const pre = useMemo(() => precheck(ctx), [ctx]);
  // Tag the answer with what it answers so results for another context or item are not shown.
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
  }, [ctx, pre, item]);
  const shown = 'note' in pre ? pre : loaded && loaded.for[0] === pre && loaded.for[1] === item ? loaded.l : null;
  return (
    <>
      {item && <UnitLine ctx={ctx} />}
      {shown ? <Shown ctx={ctx} loaded={shown} /> : <Note text="Loading backlog history…" />}
    </>
  );
}

function Shown({ ctx, loaded }: { ctx: PaceContext; loaded: Loaded }) {
  return 'note' in loaded ? <Note text={loaded.note} /> : <Drawing ctx={ctx} {...loaded} />;
}

function Drawing({ ctx, d, cautions }: { ctx: PaceContext; d: Drawn; cautions: string[] }) {
  const { points, sim, future } = d;
  const { short, long } = unitWords(d.unit);
  const { now } = forecastNow(d);
  const sprintAt = (k: number): FutureSprint | undefined => future[k - 1];
  const endOf = (k: number): number => forecastEnd(d, k);
  const draw = useCallback((plot: Plot) => <ForecastMarks ctx={ctx} d={d} plot={plot} />, [ctx, d]);

  const sentence = forecastSentence(d);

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

  const full = (
    <>
      <p className="pace-forecast-line">{sentence}</p>
      {d.notes.map((w, i) => (
        <Note key={i} text={w} />
      ))}
    </>
  );
  // An image, the report and the side panel have no disclosure: the texts stay under the chart.
  const onTab = !ctx.headless && !d.item;
  return (
    <>
      {onTab && (
        <p className="pace-line">
          {sim && sim.done85 !== null
            ? `${unitWords(d.unit).amount(forecastNow(d).left)} left${d.filtered ? ' with the current filters' : ''}: ${likelyDone(d)}.`
            : sentence}
          <Cautions list={cautions} />
        </p>
      )}
      <Chart
        width={ctx.headless?.width}
        exportProject={ctx.view.projectName}
        summary={
          `Remaining ${long} of ${d.item ? d.item.label : d.filtered ? 'the backlog with the current filters' : 'the whole backlog'} ${points.length > 1 ? `at the start of each of the last ${points.length - 1} sprints${sprintsOf} and now` : 'now'}` +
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
                  : 'Remaining, whole backlog') +
              (d.sprintsOf && points.length > 1 ? `, at ${d.sprintsOf}'s sprint starts` : ''),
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
            ? `Remaining ${long}, then the forecast: the median and the 15% to 85% range of ${sim.runs.toLocaleString('en')} runs over ${sim.sample} sprint velocities`
            : `Remaining ${long}`,
          columns: ['When', 'Date', `Remaining ${short}`, `Likely range ${short}`, 'Runs done'],
          rows: [...historyRows, ...forecastRows],
        }}
      >
        {draw}
      </Chart>
      {!onTab && full}
      {d.warnings.map((w, i) => (
        <Note key={i} text={w} />
      ))}
      {onTab && (
        <AboutChart chart={forecast.title}>
          {full}
          <UnitNote ctx={ctx} unit={d.unit} teams={d.teams} />
        </AboutChart>
      )}
    </>
  );
}

const fmt = formatNumber;
// Simulation decimals add no useful detail, so show whole numbers.
const pts = (n: number): string => String(Math.round(n));

function ForecastMarks({ ctx, d, plot }: { ctx: PaceContext; d: Drawn; plot: Plot }) {
  const { points, sim, future } = d;
  const { width, height, tip } = plot;
  const { short, amount, spoken } = unitWords(d.unit);
  const { now, left } = forecastNow(d);
  const horizon = sim ? sim.bands.length - 1 : 0;
  const sprintAt = (k: number): FutureSprint | undefined => future[k - 1];
  const endOf = (k: number): number => forecastEnd(d, k);
  const outcome = (k: number): string => forecastOutcome(d, k);
  const tipOf = (p: Drawn['points'][number], i: number): Tip => {
    const prev = points[i - 1];
    const rows: Tip['rows'][number][] = [{ label: 'Remaining', value: amount(p.remaining), color: REMAINING }];
    if (prev) {
      const delta = p.remaining - prev.remaining;
      rows.push({ label: `Change since ${day(prev.b.at, now)}`, value: `${delta > 0 ? '+' : ''}${amount(delta)}` });
    }
    return { title: `${p.b.label}, ${day(p.b.at, now)}`, rows };
  };
  const tipOfSprint = (k: number): Tip => {
    const f = sprintAt(k);
    const b = sim?.bands[k];
    return {
      title: `End of ${f?.name ?? ''}, ${day(lastDay(endOf(k)), now)}${f?.extrapolated ? ' (extrapolated)' : ''}`,
      rows: [
        { label: 'Remaining, median', value: amount(Math.round(b?.mid ?? 0)), color: FORECAST },
        { label: 'Likely range', value: `${pts(b?.low ?? 0)} to ${amount(Math.round(b?.high ?? 0))}` },
        { label: 'Runs done by then', value: `${Math.round((sim?.doneBy[k] ?? 0) * 100)}%` },
      ],
    };
  };

  const end = Math.max(now + 1, endOf(horizon));
  // With no past point, leave room left of now so its label does not cover the axis.
  const start = points.length > 1 ? (points[0]?.b.at ?? now) : now - (end - now) * Math.max(0.08, 44 / width);
  const x = timeScale(new Date(start), new Date(end), width);
  const top = Math.max(1, ...points.map((p) => p.remaining), ...(sim?.bands.map((b) => b.high) ?? []));
  const y = linearScale(top, height);
  const xy = points.map((p) => ({ x: x(p.b.at), y: y(p.remaining) }));
  const ks = sim ? sim.bands.map((_, k) => k) : [];
  const forward = sim !== null && left > 0;
  return (
    <>
      <AxisLeft scale={y} width={width} unit={short} />
      <AxisBottom scale={x} height={height} />
      <Area points={xy.map((p) => ({ x: p.x, y0: y(0), y1: p.y }))} color={REMAINING} />
      <Line points={xy} color={REMAINING} />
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
        <Line points={ks.map((k) => ({ x: x(endOf(k)), y: y(sim.bands[k]?.mid ?? 0) }))} color={FORECAST} dashed />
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
              key={i}
              {...tipProps(tip, tipOfSprint(i + 1))}
              at={{ x: x(endOf(i + 1)), y: y(b.mid) }}
              color={FORECAST}
              r={3}
            />
          ))}
      {xy.map((at, i) => {
        const p = points[i] as Drawn['points'][number];
        const sprint = p.b.sprint;
        return (
          <Dot
            key={i}
            {...tipProps(
              tip,
              tipOf(p, i),
              sprint === null || d.item
                ? {}
                : {
                    onActivate: () => ctx.selectSprint(sprint),
                    label: `${p.b.label}: ${spoken(p.remaining)} remaining. Open this sprint.`,
                  },
            )}
            at={at}
            color={REMAINING}
            r={3.5}
          />
        );
      })}
    </>
  );
}

function Outcomes(props: {
  sim: NonNullable<Drawn['sim']>;
  x: (k: number) => number;
  nowX: number;
  width: number;
  height: number;
  tip: Plot['tip'];
  outcome: (k: number) => string;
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
      {outcomes.map(({ k, pct, label }, i) => {
        if (k === null) return null;
        const cx = x(k);
        let anchor: 'start' | 'middle' | 'end' = cx > width - 30 ? 'end' : 'middle';
        if (pct === '50%' && x85 !== null && x85 - cx < 44) anchor = 'end';
        else if (cx - props.nowX < 34) anchor = 'start';
        return (
          <VRule
            key={i}
            {...tipProps(props.tip, {
              title: `${pct} likely done by ${props.outcome(k)}`,
              rows: [
                { label: 'Runs done by then', value: `${Math.round((sim.doneBy[k] ?? 0) * 100)}%`, color: FORECAST },
              ],
            })}
            x={cx}
            height={height}
            color={FORECAST}
            label={label}
            anchor={anchor}
          >
            {/* A wider, invisible target, so the thin rule is easy to point at. */}
            <rect x={cx - 6} y={-18} width={12} height={height + 18} fill="transparent" />
          </VRule>
        );
      })}
    </>
  );
}
