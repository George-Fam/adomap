import type { RoadmapBar, RoadmapData, RoadmapRow } from './roadmap';

export interface RoadmapPage {
  // Columns from `first`, `last` included; the bars on it keep their column numbers of the whole plan.
  first: number;
  last: number;
  rows: RoadmapRow[];
  // Position of the first and last card of the page among all cards.
  from: number;
  to: number;
}

const isCard = (r: RoadmapRow): r is RoadmapBar => r.kind === 'card';

// Cuts between rows only. A group title never ends a page, and the next page repeats it.
export function cutRows(rows: readonly RoadmapRow[], per: number): RoadmapRow[][] {
  const pages: RoadmapRow[][] = [];
  let page: RoadmapRow[] = [];
  let group: RoadmapRow | null = null;
  for (const row of rows) {
    const head = row.kind === 'group';
    if (page.length >= (head ? per - 1 : per)) {
      pages.push(page);
      page = !head && group ? [group] : [];
    }
    if (head) group = row;
    page.push(row);
  }
  if (page.length > 0) pages.push(page);
  return pages;
}

function usedColumns(row: RoadmapRow, lastColumn: number): number[] {
  if (!isCard(row)) return [];
  return [
    ...(row.span ? [row.span.first, row.span.last] : []),
    ...(row.unplanned > 0 ? [lastColumn] : []),
    ...(row.target ? [row.target.column] : []),
  ];
}

// Cuts a long plan between rows and a wide one between sprints. Sprints before the first bar, after the last one,
// and parts of the plan that would be an empty grid are left out.
export function roadmapPages({ columns, rows }: RoadmapData, perRows: number, perColumns: number): RoadmapPage[] {
  const lastColumn = columns.length - 1;
  const used = rows.flatMap((r) => usedColumns(r, lastColumn));
  const [start, end] = [Math.min(...used), Math.max(...used)];
  const chunks = cutRows(rows, perRows);
  const pages: RoadmapPage[] = [];
  // Equal parts: a last page with one very wide sprint would waste its paper.
  const n = end - start + 1;
  const step = Math.ceil(n / Math.ceil(n / perColumns));
  for (let first = start; first <= end; first += step) {
    const last = Math.min(end, first + step - 1);
    let from = 1;
    for (const chunk of chunks) {
      const cards = chunk.filter(isCard).length;
      const drawn = chunk.some((r) => {
        const at = usedColumns(r, lastColumn);
        return (
          at.some((c) => c >= first && c <= last) || (isCard(r) && r.span && r.span.first < first && r.span.last > last)
        );
      });
      if (drawn) pages.push({ first, last, rows: chunk, from, to: from + cards - 1 });
      from += cards;
    }
  }
  return pages;
}
