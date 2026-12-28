import { Fragment, useMemo } from 'react';
import type { WorkItem } from '../../../api/generated/WorkItem';
import { criticalPath as computeCriticalPath, type CriticalPath } from '../../../domain/pace/criticalPath';
import { plural, pointsAmount } from '../../../domain/pace/stats';
import { unitWords } from '../../../domain/pace/unit';
import { formatNumber, linearScale, truncate } from '../../shared/chart/layout';
import { AxisBottom } from '../../shared/chart/axes';
import { Chart } from '../../shared/chart/frame';
import { tipProps, type Tip } from '../../shared/chart/tooltip';
import { AboutChart } from './how';
import { UnitNote } from './unit-line';
import { paceInput, withWidth, type PaceChart, type PaceContext } from './types';

const OPEN = 'var(--accent)';
const LATE = 'var(--behind)';
const CAPACITY = 'var(--s-completed)';
// Approximate width of a 12px caption character in px.
const CHAR = 7.2;

export const criticalPath: PaceChart = {
  id: 'critical-path',
  title: 'Critical path',
  wide: true,
  View: Critical,
  image: (ctx) => Promise.resolve((width) => <Critical ctx={withWidth(ctx, width)} />),
};

function Critical({ ctx }: { ctx: PaceContext }) {
  const cp = useMemo(() => computeCriticalPath(paceInput(ctx)), [ctx]);
  if ('note' in cp) return <p className="sprint-muted pace-note">{cp.note}</p>;
  return (
    <>
      <p className={`pace-verdict pace-verdict-${cp.verdict}`}>
        <strong className="chip pace-verdict-label">{cp.label}</strong>
        {` ${cp.reason}.`}
      </p>
      <Drawing ctx={ctx} cp={cp} />
      {!ctx.headless && (
        <AboutChart chart={criticalPath.title}>
          <p className="pace-note">{chainText(cp)}</p>
          <UnitNote ctx={ctx} cards />
        </AboutChart>
      )}
    </>
  );
}

function chainText({ chain, inDays, total, day, left, measure, points, capacity }: CriticalPath): string {
  const { spoken } = unitWords(measure);
  return (
    `The longest open dependency chain of the sprint: ${plural(chain.length, 'item')}, ` +
    (inDays
      ? `about ${plural(total, day)} in sequence, against ${plural(left, day)} left.`
      : `${spoken(points)}, against ${spoken(capacity)} of pace in the ${plural(left, day)} left.`)
  );
}

function Drawing({ ctx, cp }: { ctx: PaceContext; cp: CriticalPath }) {
  const { chain, inDays, day, unit, estimate, sizes, total, left, capacity, perDay } = cp;
  const { label, late } = cp;
  const words = unitWords(cp.measure);
  const { calendar } = ctx.view;
  const fmt = formatNumber;

  const amount = (n: number): string => `${fmt(n)} ${unit}`;
  const tipOf = (it: WorkItem, k: number, from: number): Tip => ({
    title: `#${it.id} ${it.title}`,
    rows: [
      { label: 'State', value: it.state },
      ...(cp.measure === 'points'
        ? [{ label: 'Points', value: it.points === null ? 'not estimated' : pointsAmount(it.points) }]
        : []),
      ...(inDays ? [{ label: 'Estimate', value: plural(estimate[k] ?? 0, day) }] : []),
      { label: 'Chain so far', value: `${fmt(from + (sizes[k] ?? 0))} of ${amount(total)}` },
      ...(late.has(it.id) ? [{ label: 'Target date', value: 'passed', color: LATE }] : []),
    ],
  });

  return (
    <Chart
      width={ctx.headless?.width}
      exportProject={ctx.view.projectName}
      summary={`${chainText(cp)} ${label}. Select an item to open it.`}
      height={150}
      margin={{ left: 56 }}
      legend={[
        { label: `Open item in the chain (width = ${inDays ? `estimated ${day}s` : words.long})`, color: OPEN },
        ...(late.size > 0 ? [{ label: 'Past its target date', color: LATE }] : []),
        inDays
          ? {
              label: `${calendar ? 'Working days' : 'Days'} left in the sprint (${fmt(left)})`,
              color: CAPACITY,
              kind: 'outline' as const,
            }
          : {
              label: `Pace until the sprint ends (${fmt(perDay)} ${words.word(perDay)}/${day})`,
              color: CAPACITY,
              kind: 'outline' as const,
            },
      ]}
      table={{
        caption: `Open items in the longest dependency chain, in order${inDays ? `, with estimated ${day}s` : ''}`,
        columns: [
          'Order',
          'Item',
          'State',
          ...(cp.measure === 'points' ? ['Points'] : []),
          ...(inDays ? [`Estimated ${day}s`] : []),
          'Chain so far',
          'Target passed',
        ],
        rows: chain.map((it, i) => [
          String(i + 1),
          `#${it.id} ${it.title}`,
          it.state,
          ...(cp.measure === 'points' ? [it.points === null ? '' : fmt(it.points)] : []),
          ...(inDays ? [fmt(estimate[i] ?? 0)] : []),
          fmt(sizes.slice(0, i + 1).reduce((a, n) => a + n, 0)),
          late.has(it.id) ? 'yes' : '',
        ]),
      }}
    >
      {({ width, height, tip }) => {
        // A horizontal axis (days, or points): `linearScale` rounds the domain; its range is turned to run left to right.
        const x = linearScale(Math.max(total, capacity), width).range([0, width]);
        const rowH = Math.min(34, (height - 22) / 2);
        const chainY = 4;
        const capY = chainY + rowH + 12;
        const block = inDays ? 1 : perDay;
        // Place labels above the bar when the full text does not fit, rather than truncating inside a short bar.
        const above: { x: number; text: string }[] = [];
        let sum = 0;
        const bars = chain.map((it, k) => {
          const n = sizes[k] ?? 0;
          const from = sum;
          sum += n;
          const w = Math.max(3, x(from + n) - x(from));
          const isLateItem = late.has(it.id);
          const text = `#${it.id} ${it.title}`;
          const inside = x(from) + 6 + text.length * CHAR <= x(from) + w - 4;
          if (!inside) above.push({ x: x(from), text });
          return (
            <Fragment key={it.id}>
              <rect
                className={isLateItem ? 'chart-bar chart-chain chart-chain-late' : 'chart-bar chart-chain'}
                x={x(from)}
                y={chainY}
                width={Math.max(0, w - 1.5)}
                height={rowH}
                rx={2}
                fill={isLateItem ? LATE : OPEN}
                {...tipProps(tip, tipOf(it, k, from), {
                  onActivate: () => ctx.actions.openItem(it.id),
                  label:
                    `#${it.id} ${it.title}, ` +
                    (cp.measure === 'points'
                      ? `${it.points === null ? 'no points' : `${fmt(it.points)} points`}, `
                      : '') +
                    `${inDays ? `${plural(n, day)} estimated, ` : ''}${it.state}` +
                    `${isLateItem ? ', past its target date' : ''}. Open this item.`,
                })}
              />
              {inside && (
                <text className="chart-bar-label chart-bar-label-on" x={x(from) + 6} y={chainY + rowH / 2} dy="0.32em">
                  {text}
                </text>
              )}
            </Fragment>
          );
        });
        return (
          <>
            {x.ticks(6).map((v) => (
              <line key={v} className="chart-grid" x1={x(v)} x2={x(v)} y1={0} y2={height} />
            ))}
            <AxisBottom scale={x} height={height} ticks={6} />
            <text className="chart-unit" x={width} y={height + 28} textAnchor="end">
              {unit}
            </text>
            {(
              [
                [chainY, 'Chain'],
                [capY, inDays ? 'Days left' : 'Pace'],
              ] as const
            ).map(([y, text]) => (
              <text key={text} className="chart-tick" x={-8} y={y + rowH / 2} dy="0.32em" textAnchor="end">
                {text}
              </text>
            ))}
            <rect
              className="chart-capacity"
              x={0}
              y={capY}
              width={Math.max(0, x(capacity))}
              height={rowH}
              rx={2}
              stroke={CAPACITY}
              fill={CAPACITY}
            />
            {x(block) >= 7 &&
              // One mark between each two days: d = 1 up to the last whole day before `left`.
              Array.from({ length: Math.max(0, Math.ceil(left) - 1) }, (_, i) => i + 1).map((d) => (
                <line
                  key={d}
                  className="chart-day-mark"
                  x1={x(block * d)}
                  x2={x(block * d)}
                  y1={capY}
                  y2={capY + rowH}
                />
              ))}
            {!inDays && x(capacity) > 120 && (
              <text className="chart-bar-label" x={8} y={capY + rowH / 2} dy="0.32em">
                {`${plural(left, day)} × ${words.amount(perDay)}`}
              </text>
            )}
            {bars}
            {/* Fit each above-bar label into the space before the next one; drop it if not even the id fits (tooltip and table have the full title). */}
            {above.map((a, i) => {
              const next = above[i + 1]?.x ?? width + 8;
              const room = Math.floor((next - a.x - 8) / CHAR);
              const id = a.text.slice(0, a.text.indexOf(' '));
              if (room < id.length) return null;
              return (
                <text key={i} className="chart-bar-label chart-chain-above" x={a.x} y={chainY - 5}>
                  {room >= a.text.length ? a.text : room <= id.length + 2 ? id : truncate(a.text, room)}
                </text>
              );
            })}
            <line
              className="chart-ref-line"
              x1={x(capacity)}
              x2={x(capacity)}
              y1={-4}
              y2={capY + rowH + 4}
              stroke={CAPACITY}
            />
          </>
        );
      }}
    </Chart>
  );
}
