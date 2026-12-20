import {
  allTeamsVelocity,
  teamVelocities,
  type AllTeamsVelocity,
  velocityData,
  type TeamVelocity,
  type VelocityEntry as Entry,
} from '../../../domain/pace/velocity';
import { h } from '../../shared/dom';
import { axisBottom, axisLeft } from '../../shared/chart/axes';
import { mountChart, type ChartHandle } from '../../shared/chart/frame';
import { bandScale, barsLayout, formatNumber, linearScale, TEAM_COLORS } from '../../shared/chart/layout';
import { drawBars, drawRefLine } from '../../shared/chart/marks';
import { s } from '../../shared/chart/svg';
import type { Tip } from '../../shared/chart/tooltip';
import { pointsElsewhere } from './points-note';
import { pointsInput, type PaceChart, type PaceChartView, type PaceContext } from './types';

const DONE = 'var(--s-completed)';
const AVERAGE = 'var(--accent)';

/** The "By team" disclosure is open; kept across renders, set per project by `setVelocityTeamsOpen`. */
let teamsOpen = false;

export function setVelocityTeamsOpen(open: boolean): void {
  teamsOpen = open;
}

function note(host: HTMLElement, text: string): { destroy(): void } {
  const p = h('p', { class: 'sprint-muted pace-note' }, text);
  host.append(p);
  return { destroy: () => p.remove() };
}

export const velocity: PaceChart = {
  id: 'velocity',
  title: 'Velocity',
  points: true,
  render(host, ctx) {
    if (!ctx.usePoints) return note(host, 'Velocity needs story points; this profile has no points field.');
    const off = pointsElsewhere(host, ctx);
    if (off) return off;
    const input = pointsInput(ctx);
    // The whole project with its teams: each team on its own sprints.
    const teams = teamVelocities(input);
    if (teams && teams.length > 0) return renderTeams(host, ctx, teams, allTeamsVelocity(input, teams));
    const { entries: data, average: avg } = velocityData(input);
    const finished = data.filter((d) => !d.running);
    if (data.length === 0) return note(host, 'No finished sprints yet.');
    const fmt = formatNumber;
    const average = avg?.value ?? null;
    const averageLabel = avg ? `avg of last ${avg.n}: ${fmt(avg.value)} pts` : '';
    const tip = (d: Entry): Tip => ({
      title: d.running ? `${d.name} (running)` : d.name,
      rows: [{ label: d.running ? 'Done so far' : 'Done', value: `${fmt(d.value)} pts`, color: DONE }],
    });
    const select = (d: Entry): void => ctx.selectSprint(d.index);

    const chart = mountChart(host, {
      width: ctx.headless?.width,
      exportProject: ctx.view.projectName,
      summary:
        `Story points done in each of the last ${finished.length} finished sprints` +
        (avg ? `, ${averageLabel}` : '') +
        (data.some((d) => d.running) ? ', and in the running sprint so far' : '') +
        '. Select a bar to open that sprint.',
      height: 230,
      legend: [
        { label: 'Done in a finished sprint', color: DONE },
        ...(data.some((d) => d.running)
          ? [{ label: 'Running sprint, so far', color: DONE, kind: 'outline' as const }]
          : []),
        ...(average === null ? [] : [{ label: averageLabel, color: AVERAGE, kind: 'dashed' as const }]),
      ],
      table: {
        caption: 'Story points done per sprint',
        columns: ['Sprint', 'Points done', 'Status'],
        rows: data.map((d) => [d.name, fmt(d.value), d.running ? 'running' : 'finished']),
      },
      draw({ g, width, height, tooltip }) {
        const x = bandScale(
          data.map((d) => d.name),
          width,
          0.35,
        );
        const y = linearScale(Math.max(1, average ?? 0, ...data.map((d) => d.value)), height);
        axisLeft(g, y, width, { unit: 'pts' });
        axisBottom(g, x, height);
        const keys = data.map((d) => d.name);
        const bars = barsLayout(
          data.map((d) => ({ values: [d.value] })),
          keys,
          x,
          y,
          'grouped',
        );
        const rects = drawBars(g, bars, () => DONE);
        const labels = s('g', { class: 'chart-values' });
        rects.forEach((r, i) => {
          const d = data[i];
          const b = bars[i];
          if (!d || !b) return;
          if (d.running) r.classList.add('chart-bar-running');
          if (d.index === ctx.sprint) r.classList.add('chart-bar-selected');
          tooltip.bind(r, tip(d), {
            onActivate: () => select(d),
            label: `${d.name}${d.running ? ', running' : ''}: ${fmt(d.value)} points done. Open this sprint.`,
          });
          labels.append(
            s(
              'text',
              { class: 'chart-value', x: b.x + b.width / 2, y: b.y - 5, 'text-anchor': 'middle' },
              fmt(d.value),
            ),
          );
        });
        if (average !== null) {
          drawRefLine(g, { y: y(average), width, color: AVERAGE });
        }
        // Value labels above the average line, so it never strikes through them.
        g.append(labels);
      },
    });
    return chart;
  },
};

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
  /** Reads out a bar, for the screen reader. */
  label(d: Entry): string;
  /** Stack each bar by these teams (`parts` of the entry), in this order, instead of one total. */
  stack?: Array<{ team: string; color: string }>;
}

/** Several panels in one chart, on one shared scale, the bars linking to their sprint. */
function mountPanels(
  host: HTMLElement,
  ctx: PaceContext,
  panels: Panel[],
  opts: Pick<Parameters<typeof mountChart>[1], 'summary' | 'legend' | 'table'>,
): ChartHandle {
  const fmt = formatNumber;
  const top = Math.max(1, ...panels.flatMap((p) => [p.average ?? 0, ...p.entries.map((d) => d.value)]));
  return mountChart(host, {
    ...opts,
    width: ctx.headless?.width,
    exportProject: ctx.view.projectName,
    // The margins (22 above, 30 below) hold the first title's top and the last axis' labels.
    height: panels.length * PANEL + (panels.length - 1) * PANEL_GAP + 22,
    draw({ g, width, tooltip }) {
      panels.forEach((panel, i) => {
        const data = panel.entries;
        const pg = s('g', { class: 'chart-team', transform: `translate(0,${i * (PANEL + PANEL_GAP)})` });
        g.append(pg);
        pg.append(s('text', { class: 'chart-value', x: 0, y: 6 }, panel.title));
        const plot = s('g', { transform: `translate(0,${PANEL_TITLE})` });
        pg.append(plot);
        const x = bandScale(
          data.map((d) => d.name),
          width,
          0.35,
        );
        const y = linearScale(top, PANEL_PLOT);
        // No unit above the axis: the panel's title is there (the legend says points).
        axisLeft(plot, y, width);
        axisBottom(plot, x, PANEL_PLOT);
        const bars = barsLayout(
          data.map((d) => ({ values: [d.value] })),
          data.map((d) => d.name),
          x,
          y,
          'grouped',
        );
        if (panel.stack) {
          drawStack(plot, panel, panel.stack, data, x, y, ctx, tooltip, fmt);
          if (panel.average !== null) drawRefLine(plot, { y: y(panel.average), width, color: AVERAGE });
          return;
        }
        const rects = drawBars(plot, bars, () => DONE);
        const labels = s('g', { class: 'chart-values' });
        rects.forEach((r, j) => {
          const d = data[j];
          const b = bars[j];
          if (!d || !b) return;
          if (d.running) r.classList.add('chart-bar-running');
          if (d.index >= 0 && d.index === ctx.sprint) r.classList.add('chart-bar-selected');
          const label = panel.label(d);
          tooltip.bind(
            r,
            panel.tip(d),
            d.index < 0
              ? { label }
              : { onActivate: () => ctx.selectSprint(d.index), label: `${label} Open this sprint.` },
          );
          labels.append(
            s(
              'text',
              { class: 'chart-value', x: b.x + b.width / 2, y: b.y - 5, 'text-anchor': 'middle' },
              fmt(d.value),
            ),
          );
        });
        if (panel.average !== null) drawRefLine(plot, { y: y(panel.average), width, color: AVERAGE });
        plot.append(labels);
      });
    },
  });
}

/** The Roadmap lane's colour of a team: by its position among the snapshot's teams. */
function teamColor(ctx: PaceContext, team: string): string {
  const i = Math.max(0, ctx.view.forecastTeams?.teams.findIndex((t) => t.team === team) ?? 0);
  return TEAM_COLORS[i % TEAM_COLORS.length] ?? DONE;
}

type Parts = Array<{ team: string; value: number }>;

/** Bars stacked by team: one segment per team, the total over the stack. A running sprint is lighter and dashed. */
function drawStack(
  plot: SVGElement,
  panel: Panel,
  stack: NonNullable<Panel['stack']>,
  data: Array<Entry & { parts?: Parts }>,
  x: ReturnType<typeof bandScale>,
  y: ReturnType<typeof linearScale>,
  ctx: PaceContext,
  tooltip: Parameters<Parameters<typeof mountChart>[1]['draw']>[0]['tooltip'],
  fmt: (n: number) => string,
): void {
  const keys = data.map((d) => d.name);
  const bars = barsLayout(
    data.map((d) => ({ values: stack.map((st) => d.parts?.find((p) => p.team === st.team)?.value ?? 0) })),
    keys,
    x,
    y,
    'stacked',
  );
  const rects = drawBars(plot, bars, (b) => stack[b.series]?.color ?? DONE);
  rects.forEach((r, i) => {
    const b = bars[i];
    const d = data[b?.row ?? -1];
    const st = stack[b?.series ?? -1];
    if (!b || !d || !st) return;
    if (b.value === 0) {
      r.setAttribute('visibility', 'hidden');
      return;
    }
    // Styles in sprint.css (`.chart-seg`): a hairline between segments, the running sprint
    // lighter and dashed in the team's colour (`--c`), the selected sprint outlined.
    r.classList.add('chart-seg');
    r.style.setProperty('--c', st.color);
    if (d.running) r.classList.add('chart-bar-running');
    if (d.index >= 0 && d.index === ctx.sprint) r.classList.add('chart-bar-selected');
    const label = `${st.team}, ${d.name}${d.running ? ', running' : ''}: ${fmt(b.value)} points done.`;
    const tip: Tip = {
      title: d.running ? `${d.name} (running)` : d.name,
      rows: [
        { label: d.running ? 'All teams, so far' : 'All teams', value: `${fmt(d.value)} pts`, color: DONE },
        { label: st.team, value: `${fmt(b.value)} pts`, color: st.color },
      ],
    };
    tooltip.bind(r, tip, { onActivate: () => ctx.selectSprint(d.index), label: `${label} Open this sprint.` });
  });
  const labels = s('g', { class: 'chart-values' });
  data.forEach((d, i) => {
    const top = Math.min(...bars.filter((b) => b.row === i && b.height > 0).map((b) => b.y), y(0));
    labels.append(
      s(
        'text',
        { class: 'chart-value', x: (x(d.name) ?? 0) + x.bandwidth() / 2, y: top - 5, 'text-anchor': 'middle' },
        fmt(d.value),
      ),
    );
  });
  plot.append(labels);
  void panel;
}

const status = (d: Entry): string => (d.running ? 'running' : 'finished');

/** The all-teams panel: the teams' points done on the default team's sprints. */
function allTeamsChart(host: HTMLElement, ctx: PaceContext, all: AllTeamsVelocity, teamNames: string[]): ChartHandle {
  const fmt = formatNumber;
  const avg = all.average ? `avg of last ${all.average.n}: ${fmt(all.average.value)} pts` : '';
  const title = `All teams · on ${all.team}'s sprints${avg ? ` · ${avg}` : ''}`;
  const partsOf = (d: Entry): Array<{ team: string; value: number }> =>
    all.entries.find((e) => e.name === d.name && e.index === d.index)?.parts ?? [];
  const running = all.entries.some((d) => d.running);
  return mountPanels(
    host,
    ctx,
    [
      {
        title,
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
    ],
    {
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
    },
  );
}

/** One panel per team, each on its own sprints. */
function byTeamChart(host: HTMLElement, ctx: PaceContext, shown: TeamVelocity[]): ChartHandle {
  const fmt = formatNumber;
  const nameOf = (t: TeamVelocity): string => (t.isDefault && shown.length > 1 ? `${t.team} (default team)` : t.team);
  const avgOf = (t: TeamVelocity): string =>
    t.data.average ? `avg of last ${t.data.average.n}: ${fmt(t.data.average.value)} pts` : '';
  const running = shown.some((t) => t.data.entries.some((d) => d.running));
  const anyAverage = shown.some((t) => t.data.average);
  return mountPanels(
    host,
    ctx,
    shown.map((t) => ({
      title: avgOf(t) ? `${nameOf(t)} · ${avgOf(t)}` : nameOf(t),
      entries: t.data.entries,
      average: t.data.average?.value ?? null,
      tip: (d) => ({
        title: `${d.running ? `${d.name} (running)` : d.name}, ${t.team}`,
        rows: [{ label: d.running ? 'Done so far' : 'Done', value: `${fmt(d.value)} pts`, color: DONE }],
      }),
      label: (d) => `${t.team}, ${d.name}${d.running ? ', running' : ''}: ${fmt(d.value)} points done.`,
    })),
    {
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
    },
  );
}

/**
 * The whole project's velocity (`teamVelocities`): "All teams" on the default team's sprints first,
 * then the per-team panels (each team's points on its own sprints) under a "By team" disclosure, closed
 * unless remembered open. The image for the MCP server (`ctx.headless`) is the "All teams" chart alone
 * (one SVG), or the per-team one when there is no all-teams series.
 */
function renderTeams(
  host: HTMLElement,
  ctx: PaceContext,
  teams: TeamVelocity[],
  all: AllTeamsVelocity | null,
): PaceChartView {
  const shown = teams.filter((t) => t.data.entries.length > 0);
  if (shown.length === 0) return note(host, 'No finished sprints yet.');
  const handles: ChartHandle[] = [];
  const names = shown.map((t) => t.team);
  if (!all) {
    handles.push(byTeamChart(host, ctx, shown));
    return { destroy: () => handles.forEach((c) => c.destroy()) };
  }
  const top = h('div', { class: 'velocity-all' });
  host.append(top);
  handles.push(allTeamsChart(top, ctx, all, names));
  if (ctx.headless) return { destroy: () => handles.forEach((c) => c.destroy()) };

  const body = h('div', { class: 'velocity-by-team-body' });
  const details = h('details', { class: 'velocity-by-team' }, h('summary', {}, 'By team'), body);
  details.open = teamsOpen;
  host.append(details);
  let mounted = false;
  // Drawn once open: a closed panel has no width to draw on.
  const mount = (): void => {
    if (mounted) return;
    mounted = true;
    handles.push(byTeamChart(body, ctx, shown));
  };
  details.addEventListener('toggle', () => {
    teamsOpen = details.open;
    ctx.onTeamsOpenChange?.(details.open);
    if (details.open) mount();
  });
  if (details.open) mount();
  return {
    destroy: () => {
      handles.forEach((c) => c.destroy());
      top.remove();
      details.remove();
    },
  };
}
