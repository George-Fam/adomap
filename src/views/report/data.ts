import { appError, isAppError, type LoadedMark } from '../../api/client';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { WorkItem } from '../../api/generated/WorkItem';
import { PACE_WORD, sprintPace, type SprintPace } from '../../domain/overview/pace';
import { day, forecastEnd, forecastNow, forecastSentence, lastDay, type Forecast } from '../../domain/pace/forecast';
import type { HistoryLoad } from '../../domain/pace/share';
import { formatNumber } from '../../domain/pace/stats';
import { defaultSprint } from '../../domain/sprintReview';
import { tableRows } from '../../domain/tableModel';
import { isDone, matchesFilters, type Filters } from '../../domain/workspace';
import type { Snoozes } from '../attention/snooze';
import type { ViewContext } from '../contract';
import { moreItems, type Line } from '../overview/changeLines';
import { decisions, whyText } from '../overview/decisions';
import { forecastText, setupOf } from '../overview/forecastLines';
import { overviewSignals, type Signal } from '../overview/model';
import { readingOf, sinceText } from '../overview/reading';
import { plural } from '../shared/format';
import { loadForecast } from '../sprint/pace/forecast';
import { paceInput, type PaceContext } from '../sprint/pace/types';
import { sortRows } from '../table/rows';
import { roadmapData, type RoadmapData } from './roadmap';
import { clip, dateRange, fetchedText } from './text';

export interface ReportInput {
  // The main team, as Overview and Table show it.
  ctx: ViewContext;
  // Null for the whole project.
  team: string | null;
  fetchedAt: number | null;
  filters: Filters;
  workingOnly: boolean;
  snoozes: Snoozes;
  // Local midnight today: snoozes end on the real day, not on the day of the data.
  now: string;
  history: HistoryLoad;
  reading?: { overlay: ProjectOverlay; loaded: LoadedMark };
}

export type Tone = 'good' | 'warn' | 'bad';

export interface Figure {
  value: string;
  label: string;
  tone?: Tone;
}

export interface ReportItem {
  id: number;
  title: string;
  who?: string;
}

export interface TableItem extends ReportItem {
  type: string;
  state: string;
  sprint: string;
  points: string;
}

export interface ReportData {
  title: string;
  about: string;
  fetched: string;
  // False once the names are taken out: the file then has no column for them.
  people: boolean;
  figures: Figure[];
  decisions: { note: string; rows: Array<ReportItem & { why: string }>; after: string[] };
  changes: { since: string; lines: string[] } | null;
  // `rest` is what page 1 has no room for.
  forecast: { note: string; lines: string[]; rest: string[] };
  reading: string[];
  roadmap: RoadmapData | null;
  items: { note: string; points: boolean; rows: TableItem[] };
}

// What the history could not be read for, and why. The reason is for the person who makes the report: it can name the
// server, so it is not in the file.
export interface Missing {
  sprint: boolean;
  forecast: boolean;
  why: string;
}

export interface Report {
  data: ReportData;
  missing: Missing | null;
  // What the charts are drawn from; null when the project has no sprint.
  pace: PaceContext | null;
  // The same at the level the Overview counts its forecast on, for the forecast and the velocity it rests on.
  counted: PaceContext | null;
}

const UNKNOWN = 'Not known';
// Page 1 must stay one page, so its long texts are cut; the item table has the full titles.
export const LIMITS = { title: 70, why: 105, who: 48, lines: 5, line: 95, notes: 2, alone: 5 };
const LISTED = 5;

function whoOf(it: WorkItem): string {
  const owner = it.external_owner ? `${it.external_owner} (external owner)` : '';
  return [it.assignee ?? '', owner].filter(Boolean).join(', ');
}

// Takes the names out of the finished data, so no later step can put one in the file.
export function withoutPeople(data: ReportData): ReportData {
  const bare = <T extends ReportItem>({ who: _, ...rest }: T): Omit<T, 'who'> => rest;
  return {
    ...data,
    people: false,
    decisions: { ...data.decisions, rows: data.decisions.rows.map(bare) },
    items: { ...data.items, rows: data.items.rows.map(bare) },
  };
}

const count = (sig: Signal, label: string, tone: Tone): Figure =>
  sig.off !== null
    ? { value: UNKNOWN, label: `${label}: ${sig.off}` }
    : { value: String(sig.count), label, ...(sig.count > 0 ? { tone } : {}) };

function paceFigure(pace: SprintPace): Figure {
  if (pace.kind === 'none') return { value: UNKNOWN, label: pace.sprint ? `${pace.sprint}: ${pace.note}` : pace.note };
  const { label, pace: word } = pace.status;
  return {
    value: PACE_WORD[word],
    label: `${pace.sprint}: ${label.toLowerCase()}, in ${pace.unit}`,
    tone: word === 'behind' ? 'warn' : 'good',
  };
}

function dateFigure(f: { note: string } | { d: Forecast }, at: 'done50' | 'done85', label: string): Figure {
  if ('note' in f || (!f.d.sim && (forecastNow(f.d).left > 0 || f.d.leftOut > 0))) return { value: UNKNOWN, label };
  const { d } = f;
  if (!d.sim) return { value: 'Done', label };
  const k = d.sim[at];
  return { value: k === null ? 'Later' : day(lastDay(forecastEnd(d, k)), forecastNow(d).now), label };
}

// Without "What changed" there is room for more notes.
function forecastLines(
  f: { note: string } | { d: Forecast },
  alone: boolean,
): Pick<ReportData['forecast'], 'lines' | 'rest'> {
  const room = alone ? LIMITS.alone : LIMITS.notes;
  if ('note' in f) return { lines: [f.note], rest: [] };
  const notes = [...f.d.notes, ...f.d.warnings];
  const rest = notes.slice(room);
  return {
    lines: [
      forecastSentence(f.d),
      ...notes.slice(0, room),
      ...(rest.length > 0 ? [`${plural(rest.length, 'more note')} at the end of the report.`] : []),
    ],
    rest,
  };
}

function changeText({ count: n, text, items }: Line, ctx: ViewContext): string {
  const some = items.length <= LISTED + 1 ? items : items.slice(0, LISTED);
  const only = items.length === 1 ? ctx.byId.get(items[0]?.id ?? 0)?.title : undefined;
  const list = some.map(({ id, detail }) =>
    [`#${id}`, only && clip(only, LIMITS.title), detail].filter(Boolean).join(' '),
  );
  const more = items.length - some.length;
  return `${n} ${text}: ${list.join(', ')}${more > 0 ? ` ${moreItems(more)}` : ''}`;
}

// Follows the date directly: " was 2 May", or a sentence of its own that starts with a full stop.
const forecastWas = (was: string): string => (was.startsWith('.') ? was : `,${was}.`);

async function changesOf({ ctx, reading, now }: ReportInput): Promise<ReportData['changes']> {
  const r = reading && readingOf(ctx, reading.overlay, reading.loaded);
  if (r?.kind !== 'changes') return null;
  const lines = r.lines.map((l) => clip(changeText(l, ctx), LIMITS.line));
  const more = lines.length - LIMITS.lines;
  const f = await forecastText(ctx, r.mark, () => Promise.resolve());
  const on = f.level ? `Forecast, counted on ${f.level}` : 'Forecast';
  return {
    since: sinceText(r.mark.read_at, new Date(now)),
    lines: [
      ...(lines.length > 0 ? lines.slice(0, LIMITS.lines) : ['No item changed.']),
      ...(more > 0 ? [`${plural(more, 'more kind')} of change`] : []),
      ...(r.notAssessed ? [r.notAssessed] : []),
      ...(f.now ? [`${on}: 50% likely done ${f.now}${forecastWas(f.was)} ${f.split ?? ''}`.trim()] : []),
    ],
  };
}

// The words of a search are not repeated: they can be a name, also when people are left out.
function filterText(f: Filters): string {
  const set = [
    ...(f.status === 'done' ? ['status done'] : []),
    ...(f.readyOnly ? ['ready only'] : []),
    ...(f.priority === null ? [] : [`priority ${f.priority}`]),
    ...(f.query.trim() ? ['a search'] : []),
  ];
  return set.length > 0 ? ` Filters: ${set.join(', ')}. The figures and the charts do not use the filters.` : '';
}

function currentSprint(ctx: ViewContext): number | null {
  const open = ctx.model.columns.map((_, i) =>
    ctx.model.groups.some((g) => (g.cells[i] ?? []).some((it) => !isDone(it))),
  );
  return defaultSprint(ctx.model.columns, ctx.asOf, open);
}

// The history is asked for in callbacks, where the compiler cannot follow the assignment.
const lostParts = (m: Missing | null): Missing | null => m;

export const missingParts = (m: Missing): string[] => [
  ...(m.sprint ? ['the sprint pace', 'the sprint burndown'] : []),
  ...(m.forecast ? ['the forecast'] : []),
];

const NO_SPRINT: SprintPace = { kind: 'none', sprint: null, note: 'No iterations in this project.' };

export async function buildReport(input: ReportInput): Promise<Report> {
  const { ctx, team, filters } = input;
  let missing: Missing | null = null;
  const history: HistoryLoad = async (r) => {
    const h = await input.history(r);
    if (!isAppError(h)) return h;
    const sprint = r.iteration !== null;
    missing = {
      sprint: sprint || missing?.sprint === true,
      forecast: !sprint || missing?.forecast === true,
      why: missing?.why ?? h.message,
    };
    return appError(h.code, h.code);
  };
  const { model, profile, byId } = ctx;
  const sprint = currentSprint(ctx);
  const pace: PaceContext | null =
    sprint === null
      ? null
      : {
          view: ctx,
          sprint,
          usePoints: profile.fields.points !== null,
          visible: () => true,
          selectSprint: () => undefined,
          actions: { select: () => undefined, openItem: () => undefined },
          history,
        };
  // The Sprint view forecasts the present Cards level, the Overview always the level that carries the points. One sheet
  // must not show two dates for one question, so the report takes the Overview's.
  const setup = setupOf(ctx);
  const counted = pace && { ...pace, view: { ...ctx, model: setup.input.model } };
  const snapshots = (r: HistoryRequest): Promise<readonly HistorySnapshot[] | null> =>
    history(r).then((h) => (isAppError(h) ? null : h.snapshots));
  const [sprintLoaded, forecastLoaded] = await Promise.all([
    pace ? sprintPace(paceInput(pace), byId.values(), snapshots, input.workingOnly) : NO_SPRINT,
    counted ? loadForecast(counted) : { note: 'No forecast: the project has no sprints.' },
  ]);
  const lost = lostParts(missing);
  // The page says "Refresh to try again", which a reader of the file cannot do.
  const sprintNow: SprintPace = lost?.sprint
    ? { kind: 'none', sprint: sprintLoaded.sprint, note: 'its history could not be read' }
    : sprintLoaded;
  const forecast = lost?.forecast
    ? { note: 'No forecast: the history of the project could not be read when this report was made.' }
    : forecastLoaded;
  const { heldUp, late, done } = overviewSignals(ctx);
  const level = profile.levels[model.cardLevel]?.name ?? 'cards';
  const top = decisions(ctx, input.snoozes, input.now);
  const matches = (it: WorkItem): boolean => matchesFilters(it, filters, ctx.ready.has(it.id));
  const listed = sortRows(
    tableRows(model).filter((r) => !isDone(r.item) && matches(r.item)),
    null,
  );
  const roadmap = roadmapData(ctx, matches);
  const column = sprint === null ? undefined : model.columns[sprint];
  const dates = column ? dateRange(column.start, column.finish) : '';
  const name = ctx.projectName ?? 'Project';
  const changes = await changesOf(input);
  const data: ReportData = {
    title: `${clip(name, LIMITS.title)}: status report`,
    about: [
      team === null ? 'Whole project.' : `Team ${team}.`,
      ...(column ? [`${column.name}${dates ? `, ${dates}` : ''}.`] : []),
    ].join(' '),
    fetched: fetchedText(new Date(input.fetchedAt === null ? ctx.asOf : input.fetchedAt * 1000)),
    people: true,
    figures: [
      paceFigure(sprintNow),
      count(heldUp, 'held up', 'bad'),
      count(late, 'late', 'warn'),
      { value: `${done.done} of ${done.count}`, label: `${level} done` },
      dateFigure(forecast, 'done50', '50% likely done'),
      dateFigure(forecast, 'done85', '85% likely done'),
    ],
    decisions: {
      note: top.total > top.rows.length ? `top ${top.rows.length} of ${top.total}` : '',
      rows: top.rows.map((r) => ({
        id: r.item.id,
        title: clip(r.item.title, LIMITS.title),
        why: clip(whyText(r), LIMITS.why),
        who: clip(whoOf(r.item), LIMITS.who),
      })),
      after: [
        ...(top.rows.length === 0 ? ['Nothing needs attention right now.'] : []),
        ...(top.snoozed > 0 ? [`${plural(top.snoozed, 'snoozed item is', 'snoozed items are')} not listed.`] : []),
        ...(top.notChecked ? [top.notChecked] : []),
      ],
    },
    changes,
    forecast: {
      note: setup.level === model.cardLevel ? '' : `counted on ${profile.levels[setup.level]?.name ?? ''}`,
      ...forecastLines(forecast, changes === null),
    },
    reading: [
      'This is a read-only copy of Azure DevOps data from the time above. It does not update.',
      ...(lost ? [`Not in this report, because the history could not be read: ${missingParts(lost).join(', ')}.`] : []),
      'Held up: blocked items and open external dependencies. Late: past the target date, or in an ended sprint without a target date.',
    ],
    roadmap,
    items: {
      note: `Open cards at the level ${level}.${filterText(filters)}${roadmap ? '' : ' There is no Roadmap: none of them is planned in a sprint.'}`,
      points: listed.some((r) => r.item.points !== null),
      rows: listed.map(({ item, columnName }) => ({
        id: item.id,
        title: item.title,
        type: item.item_type,
        state: item.state,
        sprint: columnName,
        points: item.points === null ? '' : formatNumber(item.points),
        who: whoOf(item),
      })),
    },
  };
  return { data, missing: lost, pace, counted };
}
