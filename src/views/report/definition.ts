import { FONT, PAD, palette, resolve, textWidth, type Composed } from '../shared/chart/still';
import type { Figure, ReportData, ReportItem } from './data';
import { roadmapPages, type RoadmapPage } from './pages';
import type { RoadmapData } from './roadmap';
import { CATEGORY, HEAD, LABEL, MIN_COLUMN, ROW, roadmapSvg, targetMark } from './roadmapSvg';

export type Paper = 'A4' | 'LETTER';

// Width and height in points, upright.
export const PAPER: Record<Paper, readonly [number, number]> = { A4: [595.28, 841.89], LETTER: [612, 792] };
export const MARGIN = { side: 36, top: 34, bottom: 36 };
// Drawn narrower than on the page, so their text stays readable at the width of the paper.
export const CHART_WIDTH = 760;
// The heading and the legend above a Roadmap page.
const ROADMAP_TOP = 52;

export const COLORS = palette('light');
export const color = (name: string): string => resolve(`var(--${name})`, COLORS);

export type Content = string | { [key: string]: unknown } | Content[];

// Room for running text, and the least the title column of a table gets.
const PROSE = 500;
const STAR = 130;

// pdfmake makes a column as wide as its longest word, past the edge of the page. Only such a word may break anywhere.
function breakable(text: string, size: number, width: number): string | Content[] {
  const wide = (word: string): boolean => textWidth(word, size) > width;
  const parts = text.split(/(\s+)/);
  return parts.some(wide) ? parts.map((t) => (wide(t) ? { text: t, wordBreak: 'break-all' } : { text: t })) : text;
}

const muted = (text: string, more: object = {}, width = PROSE): Content => ({
  text: breakable(text, 9, width),
  color: color('muted'),
  ...more,
});
const heading = (text: string, note = ''): Content => ({
  text: [{ text, bold: true, fontSize: 12 }, ...(note ? [{ text: `  ${note}`, color: color('muted') }] : [])],
  margin: [0, 4, 0, 2],
});
const list = (lines: readonly string[]): { [key: string]: unknown } => ({
  ul: lines.map((text) => ({ text: breakable(text, 9, PROSE) })),
});

const LINES = {
  hLineWidth: (i: number, node: { table: { body: unknown[] } }) => (i === 0 || i === node.table.body.length ? 0 : 0.5),
  vLineWidth: () => 0,
  hLineColor: () => color('line'),
  paddingTop: () => 3,
  paddingBottom: () => 3,
  paddingLeft: () => 5,
  paddingRight: () => 5,
};
const BOXES = {
  hLineWidth: () => 0.5,
  vLineWidth: () => 0.5,
  hLineColor: () => color('line'),
  vLineColor: () => color('line'),
  paddingTop: () => 2,
  paddingBottom: () => 2,
  paddingLeft: () => 6,
  paddingRight: () => 6,
};

interface Column<T> {
  head: string;
  width: number | '*';
  text: (row: T) => string;
  right?: boolean;
}

function table<T>(columns: ReadonlyArray<Column<T>>, rows: readonly T[]): Content {
  const align = (c: Column<T>): object => (c.right ? { alignment: 'right' } : {});
  return {
    table: {
      headerRows: 1,
      keepWithHeaderRows: 1,
      dontBreakRows: true,
      widths: columns.map((c) => c.width),
      body: [
        columns.map((c) => ({ text: c.head, bold: true, fillColor: color('head'), ...align(c) })),
        ...rows.map((r) =>
          columns.map((c) => ({
            text: breakable(c.text(r), 8.5, (c.width === '*' ? STAR : c.width) - 10),
            ...align(c),
          })),
        ),
      ],
    },
    layout: LINES,
    fontSize: 8.5,
  };
}

const NUMBER: Column<ReportItem> = { head: '#', width: 34, text: (r) => String(r.id) };
const TITLE: Column<ReportItem> = { head: 'Title', width: '*', text: (r) => r.title };
const who = (data: ReportData): Array<Column<ReportItem>> =>
  data.people ? [{ head: 'Assignee', width: 82, text: (r) => r.who ?? '' }] : [];

// The pace has the longest explanation, the forecast dates have none.
export const figureWidth = ({ label }: Figure, i: number): number | '*' => (i === 0 ? 112 : label ? '*' : 58);

function firstPage(data: ReportData): Content[] {
  const { decisions, changes } = data;
  return [
    { text: breakable(data.title, 14, PROSE), bold: true, fontSize: 14 },
    muted(`${data.about} ${data.fetched}.`, { margin: [0, 1, 0, 2] }),
    {
      table: {
        widths: data.figures.map(figureWidth),
        body: [
          data.figures.map(({ name, value, label }) => ({
            stack: [
              muted(name, { fontSize: 7.5 }, 62),
              { text: value, fontSize: 10, bold: true },
              muted(label, { fontSize: 7.5 }, 55),
            ],
          })),
        ],
      },
      layout: BOXES,
    },
    heading('Needs attention', decisions.note),
    ...(decisions.rows.length > 0
      ? [table([NUMBER, TITLE, { head: 'Why', width: 190, text: (r) => r.why }, ...who(data)], decisions.rows)]
      : []),
    ...decisions.after.map((t) => muted(t, { margin: [0, 3, 0, 0] })),
    ...(changes ? [heading('What changed', changes.since), { ...list(changes.lines), fontSize: 8 }] : []),
    heading('Forecast', data.forecast.note),
    ...data.forecast.lines.map((text, i) =>
      i === 0 ? { text } : muted(text, { margin: [0, 1.5, 0, 0], fontSize: 7.5 }),
    ),
    heading('How to read this'),
    { ...list(data.reading), color: color('muted'), fontSize: 7.5 },
  ];
}

// Charts may shrink this much to share a page.
const SHRINK = 0.8;
const GAP = 6;

// Scaled to the width of the text. Never cut: one that does not fit goes to the next page, one taller than a page shrinks.
function chartPages(charts: readonly Composed[], width: number, height: number): Content[] {
  const full = (width + 2 * PAD) / CHART_WIDTH;
  const all = charts.reduce((n, c) => n + c.height * full + GAP, 0);
  const shared = all > height && height / all >= SHRINK ? full * (height / all) : full;
  return charts.map((c, i) => {
    const scale = Math.min(shared, (height - GAP) / c.height);
    return {
      svg: c.svg,
      width: c.width * scale,
      margin: [-PAD * scale, 0, 0, GAP],
      ...(i === 0 ? { pageBreak: 'before' } : {}),
    };
  });
}

function roadmapLegend(width: number): string {
  const parts: string[] = [];
  let x = 0;
  const add = (mark: string, wide: number, label: string): void => {
    parts.push(mark, `<text x="${x + wide}" y="10" font-size="7.5" fill="${color('muted')}">${label}</text>`);
    x += wide + textWidth(label, 7.5) + 12;
  };
  for (const [category, label] of CATEGORY)
    add(`<rect x="${x}" y="3" width="9" height="9" fill="${color(`s-${category}`)}" fill-opacity="0.6"/>`, 13, label);
  add(
    `<rect x="${x}" y="3.5" width="16" height="8" fill="${color('accent')}" fill-opacity="0.2" stroke="${color('accent')}" stroke-width="0.6"/><rect x="${x}" y="3.5" width="7" height="8" fill="${color('accent')}" fill-opacity="0.6"/>`,
    20,
    'Dark part: done',
  );
  add(targetMark(x + 4, 7.5, color('fg'), false, false), 8, 'Target date');
  add(targetMark(x + 6, 7.5, color('fg'), true, false), 10, 'No target date: end of sprint');
  add(targetMark(x + 6, 7.5, color('behind'), true, false), 10, 'Late');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="16" viewBox="0 0 ${width} 16">${parts.join('')}</svg>`;
}

export function roadmapCut(paper: Paper): { width: number; perRows: number; perColumns: number } {
  const [short, long] = PAPER[paper];
  const width = long - 2 * MARGIN.side;
  return {
    width,
    perRows: Math.floor((short - MARGIN.top - MARGIN.bottom - ROADMAP_TOP - HEAD) / ROW),
    perColumns: Math.floor((width - LABEL) / MIN_COLUMN),
  };
}

function roadmapSection(data: RoadmapData, paper: Paper): Content[] {
  const { width, perRows, perColumns } = roadmapCut(paper);
  const total = data.rows.filter((r) => r.kind === 'card').length;
  const names = (p: RoadmapPage): string => {
    const [a, b] = [data.columns[p.first]?.name ?? '', data.columns[p.last]?.name ?? ''];
    return a === b ? a : `${a} to ${b}`;
  };
  return roadmapPages(data, perRows, perColumns).map((p) => ({
    pageOrientation: 'landscape',
    pageBreak: 'before',
    stack: [
      heading('Roadmap', `${names(p)}, cards ${p.from} to ${p.to} of ${total}`),
      { svg: roadmapLegend(width), width, margin: [0, 0, 0, 3] },
      { svg: roadmapSvg(data, p, width, COLORS), width },
    ],
  }));
}

function itemsSection({ items, ...data }: ReportData): Content {
  const columns: Array<Column<(typeof items.rows)[number]>> = [
    NUMBER,
    TITLE,
    { head: 'Type', width: 66, text: (r) => r.type },
    { head: 'State', width: 62, text: (r) => r.state },
    { head: 'Sprint', width: 62, text: (r) => r.sprint },
    ...who({ items, ...data }),
    ...(items.points ? [{ head: 'Points', width: 32, text: (r: { points: string }) => r.points, right: true }] : []),
  ];
  return {
    pageOrientation: 'portrait',
    pageBreak: 'before',
    stack: [
      heading('Open cards', String(items.rows.length)),
      muted(items.note, { margin: [0, 0, 0, 6] }),
      ...(items.rows.length > 0 ? [table(columns, items.rows)] : ['No open card to list.']),
    ],
  };
}

export function definition(data: ReportData, charts: readonly Composed[], paper: Paper): object {
  const [width, height] = PAPER[paper];
  const inner = width - 2 * MARGIN.side;
  const small = { color: color('muted'), fontSize: 7.5 };
  return {
    pageSize: { width, height },
    pageMargins: [MARGIN.side, MARGIN.top, MARGIN.side, MARGIN.bottom],
    info: { title: data.title, creator: 'adomap', producer: 'pdfmake' },
    language: 'en',
    defaultStyle: { font: FONT, fontSize: 9, color: color('fg'), lineHeight: 1.1 },
    footer: (page: number, pages: number): Content => ({
      margin: [MARGIN.side, 12, MARGIN.side, 0],
      columns: [
        { text: `${data.title}. ${data.fetched}`, ...small },
        { text: `Page ${page} of ${pages}`, alignment: 'right', width: 70, ...small },
      ],
    }),
    content: [
      ...firstPage(data),
      ...chartPages(charts, inner, height - MARGIN.top - MARGIN.bottom - 8),
      ...(data.roadmap ? roadmapSection(data.roadmap, paper) : []),
      itemsSection(data),
      ...(data.forecast.rest.length > 0 ? [heading('More about the forecast'), list(data.forecast.rest)] : []),
    ],
  };
}
