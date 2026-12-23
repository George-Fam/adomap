import { esc, resolve, textWidth } from '../shared/chart/still';
import type { RoadmapPage } from './pages';
import type { RoadmapBar, RoadmapData } from './roadmap';
import { clip } from './text';

export const ROW = 19;
export const HEAD = 26;
export const LABEL = 180;
export const MIN_COLUMN = 56;

export const CATEGORY: ReadonlyArray<readonly [RoadmapBar['category'], string]> = [
  ['proposed', 'Not started'],
  ['in_progress', 'In progress'],
  ['resolved', 'Resolved'],
];

const fit = (text: string, size: number, width: number, bold = false): string =>
  clip(text, Math.max(2, Math.floor(width / textWidth('x', size, bold))));

const text = (x: number, y: number, size: number, fill: string, value: string, more = ''): string =>
  `<text x="${x}" y="${y}" font-size="${size}" fill="${fill}"${more}>${esc(value.replace(/\p{Cc}/gu, ' '))}</text>`;
const rect = (x: number, y: number, w: number, h: number, fill: string, more = ''): string =>
  `<rect x="${x}" y="${y}" width="${Math.max(0, w)}" height="${h}" fill="${fill}"${more}/>`;
const line = (x1: number, y1: number, x2: number, y2: number, stroke: string): string =>
  `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="0.5"/>`;

const BOLD = ' font-weight="bold"';

// The marks of the board: a line for a target date, a box for the end of a sprint, an arrow past the last dated sprint.
export function targetMark(x: number, y: number, color: string, sprintEnd: boolean, after: boolean): string {
  const mark = sprintEnd
    ? `<rect x="${x - 5}" y="${y - 7}" width="5" height="14" fill="#ffffff" stroke="${color}" stroke-width="1"/>`
    : rect(x - 2, y - 7.5, 2.5, 15, color);
  return after ? `${mark}<path d="M${x + 2} ${y - 3.5}L${x + 6} ${y}L${x + 2} ${y + 3.5}Z" fill="${color}"/>` : mark;
}

// One page of the Roadmap: the sprint header and the titles are drawn on every page.
export function roadmapSvg(
  data: RoadmapData,
  page: RoadmapPage,
  width: number,
  colors: ReadonlyMap<string, string>,
): string {
  const c = (name: string): string => resolve(`var(--${name})`, colors);
  const n = page.last - page.first + 1;
  const w = (width - LABEL) / n;
  const height = HEAD + page.rows.length * ROW;
  const x = (column: number): number => LABEL + (column - page.first) * w;
  const out: string[] = [rect(0, 0, width, HEAD, c('head'))];

  for (let i = page.first; i <= page.last; i++) {
    const col = data.columns[i];
    if (!col) continue;
    if (col.current) {
      out.push(rect(x(i), HEAD, w, height - HEAD, c('accent'), ' fill-opacity="0.08"'));
      out.push(rect(x(i), HEAD - 2, w, 2, c('accent')));
    }
    out.push(text(x(i) + 4, 11, 7.5, c('fg'), fit(col.name, 7.5, w - 6, true), BOLD));
    out.push(text(x(i) + 4, 20, 6, c('muted'), fit(col.dates, 6, w - 6)));
    out.push(line(x(i), 0, x(i), height, c('line')));
  }

  const bar = (row: RoadmapBar, y: number): void => {
    const color = c(`s-${row.category}`);
    if (row.span && row.span.first <= page.last && row.span.last >= page.first) {
      const { first, last } = row.span;
      // A bar cut by the page runs to its edge; the percentage stands where the bar ends.
      const left = first < page.first ? x(page.first) : x(first) + 2;
      const right = last > page.last ? x(page.last + 1) : x(last + 1) - 2;
      const [from, to] = [x(first) + 2, x(last + 1) - 2];
      const done = Math.min(right, from + (to - from) * row.pct);
      out.push(
        rect(left, y + 3.5, right - left, 12, color, ` fill-opacity="0.2" stroke="${color}" stroke-width="0.6"`),
      );
      if (done > left) out.push(rect(left, y + 3.5, done - left, 12, color, ' fill-opacity="0.6"'));
      let at = left + 3;
      if (row.blocked > 0 && first >= page.first) {
        const label = `${row.blocked} blocked`;
        const wide = textWidth(label, 6.5, true) + 6;
        out.push(rect(at, y + 5, wide, 9, '#ffffff', ' rx="2"'));
        out.push(text(at + 3, y + 12, 6.5, c('blocked'), label, BOLD));
        at += wide;
      }
      if (last <= page.last && right - at > 20) {
        out.push(rect(right - 25, y + 5, 23, 9, '#ffffff', ' rx="2" fill-opacity="0.85"'));
        out.push(text(right - 4, y + 12, 6.5, c('fg'), `${Math.round(row.pct * 100)}%`, `${BOLD} text-anchor="end"`));
      }
    }
    const end = data.columns.length - 1;
    if (row.unplanned > 0 && end <= page.last) {
      out.push(
        rect(
          x(end) + 2,
          y + 3.5,
          w - 4,
          12,
          '#ffffff',
          ` stroke="${c('behind')}" stroke-width="0.8" stroke-dasharray="3 2"`,
        ),
      );
      out.push(text(x(end) + w / 2, y + 12, 6.5, c('behind'), `${row.unplanned} open`, `${BOLD} text-anchor="middle"`));
    }
    const t = row.target;
    if (t && t.column >= page.first && t.column <= page.last) {
      const at = Math.min(x(t.column + 1), Math.max(x(t.column) + 6, x(t.column) + t.frac * w));
      out.push(targetMark(at, y + 9.5, c(t.late ? 'behind' : 'fg'), t.sprintEnd, t.after));
    }
  };

  page.rows.forEach((row, i) => {
    const y = HEAD + i * ROW;
    if (row.kind === 'group') {
      out.push(rect(0, y, width, ROW, c('track')));
      out.push(text(5, y + 12.5, 8, c('fg'), fit(row.title, 8, LABEL - 10, true), BOLD));
      out.push(text(LABEL + 5, y + 12.5, 7, c('muted'), row.meta));
    } else {
      out.push(text(12, y + 12.5, 8, c('fg'), fit(row.title, 8, LABEL - 16)));
      bar(row, y);
    }
    out.push(line(0, y + ROW, width, y + ROW, c('line')));
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${out.join('')}</svg>`;
}
