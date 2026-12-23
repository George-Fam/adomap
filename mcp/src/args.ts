import { z } from 'zod';
import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import type { HistoryResult } from '../../src/api/generated/HistoryResult';
import type { Profile } from '../../src/api/generated/Profile';
import type { WorkItem } from '../../src/api/generated/WorkItem';
import { visibleLevels, type MapColumn, type MapOptions } from '../../src/domain/mapModel';
import type { PaceInput } from '../../src/domain/pace/input';
import type { BurndownUnit } from '../../src/domain/pace/unit';
import { defaultSprint, sprintIndices } from '../../src/domain/sprintReview';
import { isDone } from '../../src/domain/workspace';
import { eventDay } from '../../src/views/shared/format';
import type { Overlay } from '../../src/views/sprint/pace/overlays';
import type { PaceChart } from '../../src/views/sprint/pace/types';
import { ToolError } from './cli';
import type { Context } from './context';
import type { Composed, Theme } from '../../src/views/shared/chart/still';
import { WIDTH } from './render';

export type Args = Record<string, unknown>;

export interface ToolEnv {
  history(req: HistoryRequest): Promise<HistoryResult>;
}

export const NO_HISTORY: ToolEnv = {
  history: () => Promise.reject(new ToolError('No history available.')),
};

export interface ToolCharts {
  charts: PaceChart[];
  input: PaceInput;
  workingOnly: boolean;
  overlays?: readonly Overlay[];
  unit?: BurndownUnit;
}

export interface Tool {
  name: string;
  description: string;
  precheck?(args: Args): void;
  inputSchema: z.ZodObject;
  run(ctx: Context, args: Args, env: ToolEnv): unknown;
  text?(result: object): string;
  charts?(ctx: Context, args: Args): ToolCharts;
  image?(
    ctx: Context,
    args: Args,
  ): { input: PaceInput; svg: (subtitle: string, width: number, theme: Theme) => Composed };
}

export function defineTool<S extends z.ZodObject>(spec: {
  name: string;
  description: string;
  inputSchema: S;
  precheck?: (args: z.infer<S>) => void;
  run: (ctx: Context, args: z.infer<S>, env: ToolEnv) => unknown;
  text?: (result: object) => string;
  charts?: (ctx: Context, args: z.infer<S>) => ToolCharts;
  image?: (
    ctx: Context,
    args: z.infer<S>,
  ) => { input: PaceInput; svg: (subtitle: string, width: number, theme: Theme) => Composed };
}): Tool {
  return spec as unknown as Tool;
}

export const REFRESH_NOTE =
  'Reads the data the adomap desktop app last fetched (its cache). refresh: true fetches fresh data from the server ' +
  'through adomap-cli instead (read-only); a project the app has never refreshed needs it.';

export const NO_ITERATIONS = 'No iterations in this project.';

const common = {
  project: z
    .string()
    .optional()
    .describe('Project name (any case) or id, as tracked in the app. Default: the project the app shows.'),
  refresh: z
    .boolean()
    .optional()
    .describe('Fetch fresh data from the server instead of reading the app cache. Slower.'),
  card_level: z
    .string()
    .optional()
    .describe(
      'Level name of the cards (dependencies, waves and sprints are computed between cards), e.g. "Stories". ' +
        'Default: the second visible level of the profile. get_project_summary lists the levels.',
    ),
  group_level: z
    .string()
    .optional()
    .describe(
      'Level name of the groups (rows of the map). Default: the first visible level of the profile; with card_level ' +
        'alone, the visible level above it. Must not be below the card level.',
    ),
};

export const limitProp = (what: string, dflt: number) =>
  z
    .number()
    .int()
    .min(1)
    .max(500)
    .optional()
    .describe(`Most ${what} to list (default ${dflt}). Counts always cover everything.`);

export const optBool = (description: string) => z.boolean().optional().describe(description);
export const optStr = (description: string) => z.string().optional().describe(description);
export const itemId = z.number().int().describe('Work item id.');

export const sprintArg = optStr(
  'Sprint name or iteration path (any case). Default: the current sprint, else the last started.',
);

export function schema<T extends z.ZodRawShape>(props: T) {
  return z.strictObject({ ...common, ...props });
}

export function paceSchema<T extends z.ZodRawShape>(props: T) {
  return schema({
    sprint: sprintArg,
    ...props,
    image: optBool('Also return the chart as a PNG image, drawn as the app draws it (default false).'),
    theme: z.enum(['light', 'dark']).optional().describe('Colours of the image (default light).'),
    width: z
      .number()
      .int()
      .optional()
      .describe(`Width of the image in px (default ${WIDTH.default}; ${WIDTH.min} to ${WIDTH.max}).`),
  });
}

function formatZodError(error: z.ZodError): string {
  return error.issues.map((i) => (i.path.length > 0 ? `${i.path.join('.')}: ${i.message}` : i.message)).join('; ');
}

export function parseToolArgs(tool: Tool, args: Args): Args {
  const parsed = tool.inputSchema.safeParse(args);
  if (!parsed.success) throw new ToolError(formatZodError(parsed.error));
  return parsed.data;
}

const sourceSchema = z.object({
  project: common.project,
  refresh: common.refresh,
});

export function sourceArgs(args: Args): { project?: string; refresh: boolean } {
  const parsed = sourceSchema.safeParse(args);
  if (!parsed.success) throw new ToolError(formatZodError(parsed.error));
  const project = parsed.data.project?.trim();
  if (project === '') throw new ToolError('project must not be empty. Leave it out for the project the app shows.');
  return { ...(project !== undefined ? { project } : {}), refresh: parsed.data.refresh ?? false };
}

export function levelOptions(profile: Profile, args: { card_level?: string; group_level?: string }): MapOptions {
  const find = (key: 'card_level' | 'group_level'): number | undefined => {
    const name = args[key]?.trim();
    if (!name) return undefined;
    const i = profile.levels.findIndex((l) => l.name.toLowerCase() === name.toLowerCase());
    if (i < 0) {
      throw new ToolError(`${key}: no level named "${name}". Levels: ${profile.levels.map((l) => l.name).join(', ')}.`);
    }
    return i;
  };
  const cardLevel = find('card_level');
  const groupLevel = find('group_level');
  if (groupLevel !== undefined) {
    // Matches the default card level buildMap picks when card_level is omitted.
    const card = cardLevel ?? visibleLevels(profile)[1] ?? groupLevel;
    if (groupLevel > card) {
      const name = (i: number): string => profile.levels[i]?.name ?? String(i);
      throw new ToolError(
        `group_level "${name(groupLevel)}" is below card_level "${name(card)}": groups hold cards, so pick a group ` +
          'level above the card level (or the same level for no groups).',
      );
    }
  }
  if (cardLevel === undefined) return groupLevel === undefined ? {} : { groupLevel };
  // A card level alone: group by the nearest visible level above it, or none (flat) at the top.
  const above = visibleLevels(profile).filter((i) => i < cardLevel);
  return { cardLevel, groupLevel: groupLevel ?? above[above.length - 1] ?? cardLevel };
}

export function findAnyItem(ctx: Context, id: number): WorkItem {
  return ctx.linkItems.get(id) ?? findItem(ctx, id);
}

export function findItem(ctx: Context, id: number): WorkItem {
  const it = ctx.byId.get(id);
  if (!it) {
    throw new ToolError(
      `Work item ${id} is not in the data for ${ctx.doc.project.name} (not fetched, hidden by the profile, or in another project).`,
    );
  }
  return it;
}

export const round1 = (n: number): number => Math.round(n * 10) / 10;

export const localDay = (ms: number): string => eventDay(new Date(ms).toISOString());

export function sprintOut(c: MapColumn | undefined): object | null {
  return c ? { name: c.name, start: c.start, finish: c.finish } : null;
}

export function isReadyCard(ctx: Context, card: number): boolean {
  const it = ctx.byId.get(card);
  return it !== undefined && !isDone(it) && ctx.ready.has(card);
}

export function cardsIn(ctx: Context, col: number, groupIndex?: number): WorkItem[] {
  if (groupIndex !== undefined) return ctx.model.groups[groupIndex]?.cells[col] ?? [];
  return ctx.model.groups.flatMap((g) => g.cells[col] ?? []);
}

export function pickSprint(ctx: Context, sprint?: string): number | null {
  const { columns } = ctx.model;
  const sprints = sprintIndices(columns);
  const asked = sprint?.trim();
  const want = asked?.toLowerCase();
  if (!want) {
    const open = columns.map((_, i) => cardsIn(ctx, i).some((it) => !isDone(it)));
    return defaultSprint(columns, ctx.asOf, open);
  }
  const chosen = sprints.find(
    (i) => columns[i]?.name.toLowerCase() === want || columns[i]?.path?.toLowerCase() === want,
  );
  if (chosen === undefined) {
    const names = sprints.map((i) => columns[i]?.name).join(', ');
    throw new ToolError(`No sprint named "${asked}". Sprints: ${names || 'none'}.`);
  }
  return chosen;
}
