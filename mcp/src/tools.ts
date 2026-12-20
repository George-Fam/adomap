// The MCP tools: compact, read-only answers computed by the page's own models (src/domain/,
// src/views/*/model.ts). Each tool reads one `adomap-cli snapshot` and returns plain JSON; the pace
// tools also read the history (`adomap-cli history`) the Pace panel's charts read.
import type { PaceContext } from '../../src/views/sprint/pace/types';
import { NO_HISTORY, levelOptions, parseToolArgs, sourceArgs, type Args, type Tool, type ToolEnv } from './args';
import type { SnapshotDoc } from './cli';
import { buildContext } from './context';
import { renderCharts, WIDTH, type Theme } from './render';
import {
  exportTable,
  getDependencyChain,
  getItem,
  getProjectSummary,
  getRollup,
  getWaves,
  searchItems,
} from './tools-core';
import {
  getCriticalPath,
  getCumulativeFlow,
  getCycleTime,
  getForecast,
  getSprintBurndown,
  getVelocity,
} from './tools-pace';
import { getAttention, getBlockers, getSprintReview } from './tools-review';

export { sourceArgs, type Tool, type ToolEnv };

export const TOOLS: readonly Tool[] = [
  getProjectSummary,
  getRollup,
  getWaves,
  getBlockers,
  getAttention,
  getDependencyChain,
  getSprintReview,
  getSprintBurndown,
  getCumulativeFlow,
  getVelocity,
  getForecast,
  getCycleTime,
  getCriticalPath,
  searchItems,
  getItem,
  exportTable,
];

/** Runs a tool on a snapshot. Adds where the data comes from to every answer. */
export async function runTool(tool: Tool, doc: SnapshotDoc, args: Args, env: ToolEnv = NO_HISTORY): Promise<object> {
  const parsed = parseToolArgs(tool, args);
  const ctx = buildContext(doc, levelOptions(doc.profile, parsed));
  const result = (await tool.run(ctx, parsed, env)) as object;
  const level = (i: number): string | null => doc.profile.levels[i]?.name ?? null;
  return {
    project: { id: doc.project.id, name: doc.project.name },
    fetched_at: new Date(doc.fetched_at * 1000).toISOString(),
    refreshed: doc.refreshed,
    as_of: ctx.asOf,
    levels: { group: level(ctx.model.groupLevel), card: level(ctx.model.cardLevel) },
    ...result,
  };
}

/** A PNG image as an MCP content item. */
export interface ImageContent {
  type: 'image';
  data: string;
  mimeType: 'image/png';
}

/**
 * The images of a pace tool's charts when `image` is true, drawn by the Pace panel's own chart code
 * with the same data (`env.history` answers each request once per call). None for other tools.
 */
export async function toolImages(tool: Tool, doc: SnapshotDoc, args: Args, env: ToolEnv): Promise<ImageContent[]> {
  if (!tool.charts && !tool.image) return [];
  const parsed = parseToolArgs(tool, args);
  if (!parsed.image) return [];
  const theme = (parsed.theme ?? 'light') as Theme;
  const width = (parsed.width as number | undefined) ?? WIDTH.default;
  const ctx = buildContext(doc, levelOptions(doc.profile, parsed));
  const toContent = (pngs: Awaited<ReturnType<typeof renderCharts>>): ImageContent[] =>
    pngs.map((p) => ({ type: 'image', data: Buffer.from(p.data).toString('base64'), mimeType: 'image/png' }));
  if (tool.image) {
    const { input, svg } = tool.image(ctx, parsed);
    const sprint = input.model.columns[input.sprint]?.name ?? '';
    const subtitle = `${doc.project.name} · ${sprint} · as of ${ctx.asOf.slice(0, 10)}`;
    return toContent(await renderCharts([{ svg: (w, t) => svg(subtitle, w, t) }], width, theme));
  }
  if (!tool.charts) return [];
  const { charts, input, workingOnly, overlays } = tool.charts(ctx, parsed);
  const sprint = input.model.columns[input.sprint]?.name ?? '';
  const pace: PaceContext = {
    // The whole project's teams, as the page's view has them (`src/views/context.ts`): the forecast and
    // velocity charts then run each team at its own pace, as the JSON answer and the hub do.
    view: { ...ctx, profile: input.profile, calendar: input.calendar, forecastTeams: input.teams, team: input.team },
    sprint: input.sprint,
    usePoints: input.usePoints,
    visible: input.visible,
    selectSprint: () => undefined,
    actions: { select: () => undefined, openItem: () => undefined },
    history: (req) => env.history(req).catch((e: unknown) => ({ code: 'unexpected', message: String(e) }) as const),
  };
  const subtitle = `${doc.project.name} · ${sprint} · as of ${ctx.asOf.slice(0, 10)}`;
  const jobs = charts.map((chart) => ({ chart, ctx: pace, workingOnly, overlays, subtitle }));
  return toContent(await renderCharts(jobs, width, theme));
}
