import { Accordion, AccordionHeader, AccordionItem, AccordionPanel } from '@fluentui/react-components';
import { useMemo, useState, type CSSProperties } from 'react';
import {
  allTeamsVelocity,
  teamVelocities,
  type AllTeamsVelocity,
  velocityData,
  type TeamVelocity,
  type VelocityEntry as Entry,
  noPointedItems,
} from '../../../domain/pace/velocity';
import { bandScale, barsLayout, formatNumber, linearScale, TEAM_COLORS } from '../../shared/chart/layout';
import { AxisBottom, AxisLeft } from '../../shared/chart/axes';
import { Chart, type ChartProps, type Plot } from '../../shared/chart/frame';
import { BarRect, RefLine } from '../../shared/chart/marks';
import { tipProps, type Tip } from '../../shared/chart/tooltip';
import { NO_POINTS_VELOCITY, unitOf, unitWords, type BurndownUnit } from '../../../domain/pace/unit';
import { AboutChart } from './how';
import { UnitNote } from './unit-line';
import { paceUnit, countedPace, withWidth, type PaceChart, type PaceContext } from './types';

const DONE = 'var(--s-completed)';
const AVERAGE = 'var(--accent)';
const fmt = formatNumber;

const Note = ({ text }: { text: string }) => <p className="sprint-muted pace-note">{text}</p>;

export const velocity: PaceChart = {
  id: 'velocity',
  title: 'Velocity',
  View: Velocity,
  image: (ctx) => Promise.resolve((width) => <Velocity ctx={withWidth(ctx, width)} />),
};

type Shown =
  | { note: string }
  | { teams: TeamVelocity[]; all: AllTeamsVelocity | null }
  | { data: ReturnType<typeof velocityData> };

function velocityOf(ctx: PaceContext): Shown {
  const input = countedPace(ctx);
  if (unitOf(input) === 'points' && noPointedItems(input)) return { note: NO_POINTS_VELOCITY };
  const teams = teamVelocities(input);
  if (teams && teams.length > 0) return { teams, all: allTeamsVelocity(input) };
  return { data: velocityData(input) };
}

function averageText(average: { value: number; n: number } | null, unit: BurndownUnit): string | null {
  if (!average) return null;
  const last = average.n === 1 ? 'last finished sprint' : `average of last ${average.n} finished sprints`;
  return `${unitWords(unit).amount(average.value)}/sprint (${last})`;
}

// What the chart says now, and what its bars count.
function velocityText(v: Exclude<Shown, { note: string }>, unit: BurndownUnit): { now: string; how: string } | null {
  const { Long } = unitWords(unit);
  if ('data' in v) {
    if (v.data.entries.length === 0) return null;
    return { now: averageText(v.data.average, unit) ?? '', how: `${Long} done in each finished sprint` };
  }
  const { all } = v;
  const shown = v.teams.filter((t) => t.data.entries.length > 0);
  if (shown.length === 0) return null;
  if (all) {
    const text = averageText(all.average, unit);
    return {
      now: text ? `All teams: ${text}` : '',
      how: `${Long} done per sprint by all teams together, on ${all.team}'s sprints`,
    };
  }
  const each = shown.flatMap((t) => {
    const text = averageText(t.data.average, t.unit);
    return text ? [`${t.team}: ${text}`] : [];
  });
  return { now: each.join('; '), how: 'Work done per sprint by each team, on its own sprints' };
}

const sameUnit = (teams: readonly TeamVelocity[]): BurndownUnit | null =>
  new Set(teams.map((t) => t.unit)).size === 1 ? (teams[0]?.unit ?? null) : null;

function Velocity({ ctx }: { ctx: PaceContext }) {
  const v = useMemo(() => velocityOf(ctx), [ctx]);
  const text = ctx.headless || 'note' in v ? null : velocityText(v, paceUnit(ctx));
  const teams = 'teams' in v ? v.teams.filter((t) => t.data.entries.length > 0) : [];
  const oneUnit = 'teams' in v && !v.all ? sameUnit(teams) : paceUnit(ctx);
  return (
    <>
      {text?.now && <p className="pace-line">{`${text.now}.`}</p>}
      <VelocityChart ctx={ctx} v={v} />
      {text && (
        <AboutChart chart={velocity.title}>
          <p className="pace-note">{`${text.how}.`}</p>
          <UnitNote ctx={ctx} unit={oneUnit} teams={teams} />
        </AboutChart>
      )}
    </>
  );
}

function VelocityChart({ ctx, v }: { ctx: PaceContext; v: Shown }) {
  if ('note' in v) return <Note text={v.note} />;
  if ('teams' in v) return <Teams ctx={ctx} teams={v.teams} all={v.all} />;
  const { entries: data, average: avg } = v.data;
  const { short, Long, amount, spoken } = unitWords(paceUnit(ctx));
  if (data.length === 0) return <Note text="No finished sprints yet." />;
  const finished = data.filter((d) => !d.running);
  const average = avg?.value ?? null;
  const averageLabel = avg ? `avg of last ${avg.n}: ${amount(avg.value)}` : '';
  const running = data.some((d) => d.running);
  return (
    <Chart
      width={ctx.headless?.width}
      exportProject={ctx.view.projectName}
      summary={
        `${Long} done in each of the last ${finished.length} finished sprints` +
        (avg ? `, ${averageLabel}` : '') +
        (running ? ', and in the running sprint so far' : '') +
        '. Select a bar to open that sprint.'
      }
      height={230}
      legend={[
        { label: 'Done in a finished sprint', color: DONE },
        ...(running ? [{ label: 'Running sprint, so far', color: DONE, kind: 'outline' as const }] : []),
        ...(average === null ? [] : [{ label: averageLabel, color: AVERAGE, kind: 'dashed' as const }]),
      ]}
      table={{
        caption: `${Long} done per sprint`,
        columns: ['Sprint', `${Long} done`, 'Status'],
        rows: data.map((d) => [d.name, fmt(d.value), status(d)]),
      }}
    >
      {({ width, height, tip }) => (
        <Bars
          ctx={ctx}
          data={data}
          width={width}
          height={height}
          top={Math.max(1, average ?? 0, ...data.map((d) => d.value))}
          average={average}
          tip={tip}
          tipOf={(d) => ({
            title: d.running ? `${d.name} (running)` : d.name,
            rows: [{ label: d.running ? 'Done so far' : 'Done', value: amount(d.value), color: DONE }],
          })}
          label={(d) => `${d.name}${d.running ? ', running' : ''}: ${spoken(d.value)} done.`}
          unit={short}
        />
      )}
    </Chart>
  );
}

function Bars(props: {
  ctx: PaceContext;
  data: readonly Entry[];
  width: number;
  height: number;
  top: number;
  average: number | null;
  tip: Plot['tip'];
  tipOf(d: Entry): Tip;
  label(d: Entry): string;
  unit?: string;
}) {
  const { ctx, data, width, height } = props;
  const x = bandScale(
    data.map((d) => d.name),
    width,
    0.35,
  );
  const y = linearScale(props.top, height);
  const bars = barsLayout(
    data.map((d) => ({ values: [d.value] })),
    data.map((d) => d.name),
    x,
    y,
    'grouped',
  );
  return (
    <>
      <AxisLeft scale={y} width={width} unit={props.unit} />
      <AxisBottom scale={x} height={height} />
      {bars.map((b, i) => {
        const d = data[i];
        if (!d) return null;
        const cls = [d.running && 'chart-bar-running', d.index >= 0 && d.index === ctx.sprint && 'chart-bar-selected']
          .filter(Boolean)
          .join(' ');
        const label = props.label(d);
        return (
          <BarRect
            key={i}
            bar={b}
            fill={DONE}
            className={cls || undefined}
            {...tipProps(
              props.tip,
              props.tipOf(d),
              d.index < 0
                ? { label }
                : { onActivate: () => ctx.selectSprint(d.index), label: `${label} Open this sprint.` },
            )}
          />
        );
      })}
      {props.average !== null && <RefLine y={y(props.average)} width={width} color={AVERAGE} />}
      {/* Value labels above the average line, so it never strikes through them. */}
      <g className="chart-values">
        {bars.map((b, i) => (
          <text key={i} className="chart-value" x={b.x + b.width / 2} y={b.y - 5} textAnchor="middle">
            {fmt(data[i]?.value ?? 0)}
          </text>
        ))}
      </g>
    </>
  );
}

const PANEL_TITLE = 24;
const PANEL_GAP = 14;
const PANEL_PLOT = 120;
const PANEL = PANEL_TITLE + PANEL_PLOT + 30;

interface Panel {
  title: string;
  entries: Entry[];
  average: number | null;
  tip(d: Entry): Tip;
  label(d: Entry): string;
  stack?: Array<{ team: string; color: string }>;
  unit?: BurndownUnit;
}

function Panels(props: { ctx: PaceContext; panels: Panel[]; opts: Pick<ChartProps, 'summary' | 'legend' | 'table'> }) {
  const { ctx, panels } = props;
  // Share a scale for comparable bars within one unit; never mix points and items.
  const topOf = (unit: Panel['unit']): number =>
    Math.max(
      1,
      ...panels.filter((p) => p.unit === unit).flatMap((p) => [p.average ?? 0, ...p.entries.map((d) => d.value)]),
    );
  return (
    <Chart
      {...props.opts}
      width={ctx.headless?.width}
      exportProject={ctx.view.projectName}
      // The margins (22 above, 30 below) hold the first title's top and the last axis' labels.
      height={panels.length * PANEL + (panels.length - 1) * PANEL_GAP + 22}
    >
      {({ width, tip }) =>
        panels.map((panel, i) => (
          <g key={i} className="chart-team" transform={`translate(0,${i * (PANEL + PANEL_GAP)})`}>
            <text className="chart-value" x={0} y={6}>
              {panel.title}
            </text>
            <g transform={`translate(0,${PANEL_TITLE})`}>
              {/* No unit above the axis: the panel's title is there (the legend says points). */}
              {panel.stack ? (
                <Stack ctx={ctx} panel={panel} stack={panel.stack} width={width} top={topOf(panel.unit)} tip={tip} />
              ) : (
                <Bars
                  ctx={ctx}
                  data={panel.entries}
                  width={width}
                  height={PANEL_PLOT}
                  top={topOf(panel.unit)}
                  average={panel.average}
                  tip={tip}
                  tipOf={panel.tip}
                  label={panel.label}
                />
              )}
            </g>
          </g>
        ))
      }
    </Chart>
  );
}

// Match each team's Roadmap lane colour by its position in forecastTeams.
function teamColor(ctx: PaceContext, team: string): string {
  const i = Math.max(0, ctx.view.forecastTeams?.teams.findIndex((t) => t.team === team) ?? 0);
  return TEAM_COLORS[i % TEAM_COLORS.length] ?? DONE;
}

type Parts = Array<{ team: string; value: number }>;

function Stack(props: {
  ctx: PaceContext;
  panel: Panel;
  stack: NonNullable<Panel['stack']>;
  width: number;
  top: number;
  tip: Plot['tip'];
}) {
  const { ctx, stack, width } = props;
  const { amount, spoken } = unitWords(paceUnit(ctx));
  const data = props.panel.entries as Array<Entry & { parts?: Parts }>;
  const x = bandScale(
    data.map((d) => d.name),
    width,
    0.35,
  );
  const y = linearScale(props.top, PANEL_PLOT);
  const bars = barsLayout(
    data.map((d) => ({ values: stack.map((st) => d.parts?.find((p) => p.team === st.team)?.value ?? 0) })),
    data.map((d) => d.name),
    x,
    y,
    'stacked',
  );
  const average = props.panel.average;
  return (
    <>
      <AxisLeft scale={y} width={width} />
      <AxisBottom scale={x} height={PANEL_PLOT} />
      {bars.map((b, i) => {
        const d = data[b.row];
        const st = stack[b.series];
        const color = st?.color ?? DONE;
        // An empty segment is drawn hidden, as a gap in the order.
        if (!d || !st || b.value === 0) return <BarRect key={i} bar={b} fill={color} visibility="hidden" />;
        // .chart-seg in sprint.css reads --c for the team colour.
        const cls = [
          'chart-seg',
          d.running && 'chart-bar-running',
          d.index >= 0 && d.index === ctx.sprint && 'chart-bar-selected',
        ]
          .filter(Boolean)
          .join(' ');
        const label = `${st.team}, ${d.name}${d.running ? ', running' : ''}: ${spoken(b.value)} done.`;
        const tip: Tip = {
          title: d.running ? `${d.name} (running)` : d.name,
          rows: [
            { label: d.running ? 'All teams, so far' : 'All teams', value: amount(d.value), color: DONE },
            { label: st.team, value: amount(b.value), color: st.color },
          ],
        };
        return (
          <BarRect
            key={i}
            bar={b}
            fill={color}
            className={cls}
            style={{ '--c': st.color } as CSSProperties}
            {...tipProps(props.tip, tip, {
              onActivate: () => ctx.selectSprint(d.index),
              label: `${label} Open this sprint.`,
            })}
          />
        );
      })}
      <g className="chart-values">
        {data.map((d, i) => {
          const top = Math.min(...bars.filter((b) => b.row === i && b.height > 0).map((b) => b.y), y(0));
          return (
            <text
              key={i}
              className="chart-value"
              x={(x(d.name) ?? 0) + x.bandwidth() / 2}
              y={top - 5}
              textAnchor="middle"
            >
              {fmt(d.value)}
            </text>
          );
        })}
      </g>
      {average !== null && <RefLine y={y(average)} width={width} color={AVERAGE} />}
    </>
  );
}

const status = (d: Entry): string => (d.running ? 'running' : 'finished');

function AllTeams({ ctx, all, teamNames }: { ctx: PaceContext; all: AllTeamsVelocity; teamNames: string[] }) {
  const { Long, amount, spoken } = unitWords(paceUnit(ctx));
  const avg = all.average ? `avg of last ${all.average.n}: ${amount(all.average.value)}` : '';
  const partsOf = (d: Entry): Parts => all.entries.find((e) => e.name === d.name && e.index === d.index)?.parts ?? [];
  const running = all.entries.some((d) => d.running);
  return (
    <Panels
      ctx={ctx}
      panels={[
        {
          title: `All teams · on ${all.team}'s sprints${avg ? ` · ${avg}` : ''}`,
          entries: all.entries,
          average: all.average?.value ?? null,
          tip: (d) => ({
            title: d.running ? `${d.name} (running)` : d.name,
            rows: [
              { label: d.running ? 'All teams, so far' : 'All teams', value: amount(d.value), color: DONE },
              ...partsOf(d).map((p) => ({ label: p.team, value: amount(p.value), color: DONE })),
            ],
          }),
          label: (d) => `All teams, ${d.name}${d.running ? ', running' : ''}: ${spoken(d.value)} done.`,
          stack: teamNames.map((team) => ({ team, color: teamColor(ctx, team) })),
        },
      ]}
      opts={{
        summary:
          `${Long} done per sprint by all teams together, on ${all.team}'s sprints` +
          (avg ? `, ${avg}` : '') +
          '. Select a bar to open that sprint.',
        legend: [
          ...teamNames.map((team) => ({ label: team, color: teamColor(ctx, team) })),
          ...(running
            ? [{ label: 'Running sprint, so far (lighter, dashed)', color: DONE, kind: 'outline' as const }]
            : []),
          ...(all.average ? [{ label: avg, color: AVERAGE, kind: 'dashed' as const }] : []),
        ],
        table: {
          caption: `${Long} done per sprint, all teams, on ${all.team}'s sprints`,
          columns: ['Sprint', 'Status', 'All teams', ...teamNames],
          rows: all.entries.map((d) => [
            d.name,
            status(d),
            fmt(d.value),
            ...teamNames.map((n) => fmt(d.parts.find((p) => p.team === n)?.value ?? 0)),
          ]),
        },
      }}
    />
  );
}

function ByTeam({ ctx, shown }: { ctx: PaceContext; shown: TeamVelocity[] }) {
  const nameOf = (t: TeamVelocity): string => (t.isDefault && shown.length > 1 ? `${t.team} (default team)` : t.team);
  const avgOf = (t: TeamVelocity): string =>
    t.data.average ? `avg of last ${t.data.average.n}: ${unitWords(t.unit).amount(t.data.average.value)}` : '';
  const mixed = new Set(shown.map((t) => t.unit)).size > 1;
  const Long = mixed ? 'Work' : unitWords(shown[0]?.unit ?? paceUnit(ctx)).Long;
  const cell = (t: TeamVelocity, n: number): string => (mixed ? unitWords(t.unit).amount(n) : fmt(n));
  const running = shown.some((t) => t.data.entries.some((d) => d.running));
  const anyAverage = shown.some((t) => t.data.average);
  return (
    <Panels
      ctx={ctx}
      panels={shown.map((t) => ({
        title: avgOf(t) ? `${nameOf(t)} · ${avgOf(t)}` : nameOf(t),
        entries: t.data.entries,
        unit: t.unit,
        average: t.data.average?.value ?? null,
        tip: (d) => ({
          title: `${d.running ? `${d.name} (running)` : d.name}, ${t.team}`,
          rows: [{ label: d.running ? 'Done so far' : 'Done', value: unitWords(t.unit).amount(d.value), color: DONE }],
        }),
        label: (d) => `${t.team}, ${d.name}${d.running ? ', running' : ''}: ${unitWords(t.unit).spoken(d.value)} done.`,
      }))}
      opts={{
        summary:
          `${Long} done per sprint by each team, on its own sprints: ` +
          shown
            .map(
              (t) =>
                `${t.team}, ${t.data.entries.filter((d) => !d.running).length} finished sprints${t.data.average ? `, ${avgOf(t)}` : ''}`,
            )
            .join('; ') +
          '. Select a bar to open that sprint.',
        legend: [
          { label: `${Long} done in a finished sprint`, color: DONE },
          ...(running ? [{ label: 'Running sprint, so far', color: DONE, kind: 'outline' as const }] : []),
          ...(anyAverage
            ? [{ label: 'Average of the last 3 finished sprints', color: AVERAGE, kind: 'dashed' as const }]
            : []),
        ],
        table: {
          caption: `${Long} done per sprint, by team`,
          columns: ['Team', 'Sprint', `${Long} done`, 'Status'],
          rows: shown.flatMap((t) => t.data.entries.map((d) => [t.team, d.name, cell(t, d.value), status(d)])),
        },
      }}
    />
  );
}

function Teams({ ctx, teams, all }: { ctx: PaceContext; teams: TeamVelocity[]; all: AllTeamsVelocity | null }) {
  const [open, setOpen] = useState(ctx.prefs?.teamsOpen ?? false);
  const shown = teams.filter((t) => t.data.entries.length > 0);
  if (shown.length === 0) return <Note text="No finished sprints yet." />;
  if (!all) return <ByTeam ctx={ctx} shown={shown} />;
  const allTeams = (
    <div className="velocity-all">
      <AllTeams ctx={ctx} all={all} teamNames={shown.map((t) => t.team)} />
    </div>
  );
  if (ctx.headless) return allTeams;
  return (
    <>
      {allTeams}
      <Accordion
        className="velocity-by-team"
        collapsible
        openItems={open ? ['teams'] : []}
        onToggle={(_, data) => {
          const now = data.openItems.includes('teams');
          setOpen(now);
          ctx.prefs?.onTeamsOpenChange(now);
        }}
      >
        <AccordionItem value="teams">
          <AccordionHeader size="small">By team</AccordionHeader>
          <AccordionPanel className="velocity-by-team-body">
            <ByTeam ctx={ctx} shown={shown} />
          </AccordionPanel>
        </AccordionItem>
      </Accordion>
    </>
  );
}
