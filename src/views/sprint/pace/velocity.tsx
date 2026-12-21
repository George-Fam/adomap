import { Accordion, AccordionHeader, AccordionItem, AccordionPanel } from '@fluentui/react-components';
import { useMemo, useState, type CSSProperties } from 'react';
import {
  allTeamsVelocity,
  teamVelocities,
  type AllTeamsVelocity,
  velocityData,
  type TeamVelocity,
  type VelocityEntry as Entry,
} from '../../../domain/pace/velocity';
import { bandScale, barsLayout, formatNumber, linearScale, TEAM_COLORS } from '../../shared/chart/layout';
import { AxisBottom, AxisLeft } from '../../shared/chart/axes';
import { Chart, type ChartProps, type Plot } from '../../shared/chart/frame';
import { BarRect, RefLine } from '../../shared/chart/marks';
import { tipProps, type Tip } from '../../shared/chart/tooltip';
import { pointsAt } from './points-note';
import { pointsInput, withWidth, type PaceChart, type PaceContext } from './types';

const DONE = 'var(--s-completed)';
const AVERAGE = 'var(--accent)';
const fmt = formatNumber;

const Note = ({ text }: { text: string }) => <p className="sprint-muted pace-note">{text}</p>;

export const velocity: PaceChart = {
  id: 'velocity',
  title: 'Velocity',
  points: true,
  View: Velocity,
  image: (ctx) => Promise.resolve((width) => <Velocity ctx={withWidth(ctx, width)} />),
};

/** What the velocity chart draws for `ctx`: a note, the teams' series, or the series of the sprints. */
function velocityOf(
  ctx: PaceContext,
):
  | { note: string }
  | { teams: TeamVelocity[]; all: AllTeamsVelocity | null }
  | { data: ReturnType<typeof velocityData> } {
  if (!ctx.usePoints) return { note: 'Velocity needs story points; this profile has no points field.' };
  const at = pointsAt(ctx);
  if (at.kind !== 'here') return { note: at.note };
  const input = pointsInput(ctx);
  // The whole project with its teams: each team on its own sprints.
  const teams = teamVelocities(input);
  if (teams && teams.length > 0) return { teams, all: allTeamsVelocity(input, teams) };
  return { data: velocityData(input) };
}

function Velocity({ ctx }: { ctx: PaceContext }) {
  const v = useMemo(() => velocityOf(ctx), [ctx]);
  if ('note' in v) return <Note text={v.note} />;
  if ('teams' in v) return <Teams ctx={ctx} teams={v.teams} all={v.all} />;
  const { entries: data, average: avg } = v.data;
  if (data.length === 0) return <Note text="No finished sprints yet." />;
  const finished = data.filter((d) => !d.running);
  const average = avg?.value ?? null;
  const averageLabel = avg ? `avg of last ${avg.n}: ${fmt(avg.value)} pts` : '';
  const running = data.some((d) => d.running);
  return (
    <Chart
      width={ctx.headless?.width}
      exportProject={ctx.view.projectName}
      summary={
        `Story points done in each of the last ${finished.length} finished sprints` +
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
        caption: 'Story points done per sprint',
        columns: ['Sprint', 'Points done', 'Status'],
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
            rows: [{ label: d.running ? 'Done so far' : 'Done', value: `${fmt(d.value)} pts`, color: DONE }],
          })}
          label={(d) => `${d.name}${d.running ? ', running' : ''}: ${fmt(d.value)} points done.`}
          unit="pts"
        />
      )}
    </Chart>
  );
}

/** A series of bars with their values, an average line, the bars linking to their sprint. */
function Bars(props: {
  ctx: PaceContext;
  data: readonly Entry[];
  width: number;
  height: number;
  top: number;
  average: number | null;
  tip: Plot['tip'];
  tipOf(d: Entry): Tip;
  /** Reads out a bar, for the screen reader. */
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

/** Space above each panel for its name, and between panels. */
const PANEL_TITLE = 24;
const PANEL_GAP = 14;
/** Plot height of one panel. */
const PANEL_PLOT = 120;
const PANEL = PANEL_TITLE + PANEL_PLOT + 30;

/** One panel of a chart: a title over a series of bars and its average line. */
interface Panel {
  title: string;
  entries: Entry[];
  average: number | null;
  tip(d: Entry): Tip;
  label(d: Entry): string;
  /** Stack each bar by these teams (`parts` of the entry), in this order, instead of one total. */
  stack?: Array<{ team: string; color: string }>;
}

/** Several panels in one chart, on one shared scale. */
function Panels(props: { ctx: PaceContext; panels: Panel[]; opts: Pick<ChartProps, 'summary' | 'legend' | 'table'> }) {
  const { ctx, panels } = props;
  const top = Math.max(1, ...panels.flatMap((p) => [p.average ?? 0, ...p.entries.map((d) => d.value)]));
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
                <Stack ctx={ctx} panel={panel} stack={panel.stack} width={width} top={top} tip={tip} />
              ) : (
                <Bars
                  ctx={ctx}
                  data={panel.entries}
                  width={width}
                  height={PANEL_PLOT}
                  top={top}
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

/** The Roadmap lane's colour of a team: by its position among the snapshot's teams. */
function teamColor(ctx: PaceContext, team: string): string {
  const i = Math.max(0, ctx.view.forecastTeams?.teams.findIndex((t) => t.team === team) ?? 0);
  return TEAM_COLORS[i % TEAM_COLORS.length] ?? DONE;
}

type Parts = Array<{ team: string; value: number }>;

/** Bars stacked by team: one segment per team, the total over the stack. A running sprint is lighter and dashed. */
function Stack(props: {
  ctx: PaceContext;
  panel: Panel;
  stack: NonNullable<Panel['stack']>;
  width: number;
  top: number;
  tip: Plot['tip'];
}) {
  const { ctx, stack, width } = props;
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
        // Styles in sprint.css (`.chart-seg`): a hairline between segments, the running sprint
        // lighter and dashed in the team's colour (`--c`), the selected sprint outlined.
        const cls = [
          'chart-seg',
          d.running && 'chart-bar-running',
          d.index >= 0 && d.index === ctx.sprint && 'chart-bar-selected',
        ]
          .filter(Boolean)
          .join(' ');
        const label = `${st.team}, ${d.name}${d.running ? ', running' : ''}: ${fmt(b.value)} points done.`;
        const tip: Tip = {
          title: d.running ? `${d.name} (running)` : d.name,
          rows: [
            { label: d.running ? 'All teams, so far' : 'All teams', value: `${fmt(d.value)} pts`, color: DONE },
            { label: st.team, value: `${fmt(b.value)} pts`, color: st.color },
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

/** The all-teams panel: the teams' points done on the default team's sprints. */
function AllTeams({ ctx, all, teamNames }: { ctx: PaceContext; all: AllTeamsVelocity; teamNames: string[] }) {
  const avg = all.average ? `avg of last ${all.average.n}: ${fmt(all.average.value)} pts` : '';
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
              { label: d.running ? 'All teams, so far' : 'All teams', value: `${fmt(d.value)} pts`, color: DONE },
              ...partsOf(d).map((p) => ({ label: p.team, value: `${fmt(p.value)} pts`, color: DONE })),
            ],
          }),
          label: (d) => `All teams, ${d.name}${d.running ? ', running' : ''}: ${fmt(d.value)} points done.`,
          stack: teamNames.map((team) => ({ team, color: teamColor(ctx, team) })),
        },
      ]}
      opts={{
        summary:
          `Story points done per sprint by all teams together, on ${all.team}'s sprints` +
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
          caption: `Story points done per sprint, all teams, on ${all.team}'s sprints`,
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

/** One panel per team, each on its own sprints. */
function ByTeam({ ctx, shown }: { ctx: PaceContext; shown: TeamVelocity[] }) {
  const nameOf = (t: TeamVelocity): string => (t.isDefault && shown.length > 1 ? `${t.team} (default team)` : t.team);
  const avgOf = (t: TeamVelocity): string =>
    t.data.average ? `avg of last ${t.data.average.n}: ${fmt(t.data.average.value)} pts` : '';
  const running = shown.some((t) => t.data.entries.some((d) => d.running));
  const anyAverage = shown.some((t) => t.data.average);
  return (
    <Panels
      ctx={ctx}
      panels={shown.map((t) => ({
        title: avgOf(t) ? `${nameOf(t)} · ${avgOf(t)}` : nameOf(t),
        entries: t.data.entries,
        average: t.data.average?.value ?? null,
        tip: (d) => ({
          title: `${d.running ? `${d.name} (running)` : d.name}, ${t.team}`,
          rows: [{ label: d.running ? 'Done so far' : 'Done', value: `${fmt(d.value)} pts`, color: DONE }],
        }),
        label: (d) => `${t.team}, ${d.name}${d.running ? ', running' : ''}: ${fmt(d.value)} points done.`,
      }))}
      opts={{
        summary:
          `Story points done per sprint by each team, on its own sprints: ` +
          shown
            .map(
              (t) =>
                `${t.team}, ${t.data.entries.filter((d) => !d.running).length} finished sprints${t.data.average ? `, ${avgOf(t)}` : ''}`,
            )
            .join('; ') +
          '. Select a bar to open that sprint.',
        legend: [
          { label: 'Points done in a finished sprint', color: DONE },
          ...(running ? [{ label: 'Running sprint, so far', color: DONE, kind: 'outline' as const }] : []),
          ...(anyAverage
            ? [{ label: 'Average of the last 3 finished sprints', color: AVERAGE, kind: 'dashed' as const }]
            : []),
        ],
        table: {
          caption: 'Story points done per sprint, by team',
          columns: ['Team', 'Sprint', 'Points done', 'Status'],
          rows: shown.flatMap((t) => t.data.entries.map((d) => [t.team, d.name, fmt(d.value), status(d)])),
        },
      }}
    />
  );
}

/**
 * The whole project's velocity: "All teams" on the default team's sprints first, then the per-team
 * panels under a "By team" disclosure, closed unless remembered open. The image (`ctx.headless`) is
 * the "All teams" chart alone, or the per-team one when there is no all-teams series.
 */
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
