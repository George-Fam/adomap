import type { WorkItem } from '../../api/generated/WorkItem';

export type ColumnKey =
  'id' | 'title' | 'type' | 'group' | 'state' | 'iteration' | 'assignee' | 'points' | 'priority' | 'wave' | 'waits';

/** One table row with everything the columns show, resolved once. */
export interface TableRow {
  item: WorkItem;
  groupTitle: string;
  /** Position of the group in the model, for the default order. */
  groupIndex: number;
  column: number;
  columnName: string;
  /** 0-based wave; null for cards on or behind a cycle. */
  wave: number | null;
  /** True for a card that is part of a cycle (a null wave and not in a cycle means "after cycle"). */
  inCycle: boolean;
  /** Direct predecessor ids. */
  waits: number[];
}

export type SortDir = 'asc' | 'desc';
export interface SortState {
  key: ColumnKey;
  dir: SortDir;
}

export function waveLabel(r: Pick<TableRow, 'wave' | 'inCycle'>): string {
  if (r.wave !== null) return `W${r.wave + 1}`;
  return r.inCycle ? 'Cycle' : 'After cycle';
}

/** Waves in order, then cycle members, then cards behind a cycle. */
function waveKey(r: TableRow): number {
  if (r.wave !== null) return r.wave;
  return r.inCycle ? Number.MAX_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER;
}

const text = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

function compareKey(key: ColumnKey, a: TableRow, b: TableRow): number {
  switch (key) {
    case 'id':
      return a.item.id - b.item.id;
    case 'title':
      return text(a.item.title, b.item.title);
    case 'type':
      return text(a.item.item_type, b.item.item_type);
    case 'group':
      return a.groupIndex - b.groupIndex;
    case 'state':
      return text(a.item.state, b.item.state);
    case 'iteration':
      return a.column - b.column;
    case 'assignee':
      return text(a.item.assignee ?? '', b.item.assignee ?? '');
    case 'points':
      return (a.item.points ?? 0) - (b.item.points ?? 0);
    case 'priority':
      return (a.item.priority ?? 0) - (b.item.priority ?? 0);
    case 'wave':
      return waveKey(a) - waveKey(b);
    case 'waits':
      return a.waits.length - b.waits.length;
  }
}

/** Group, iteration, wave, id. */
export function defaultCompare(a: TableRow, b: TableRow): number {
  return a.groupIndex - b.groupIndex || a.column - b.column || waveKey(a) - waveKey(b) || a.item.id - b.item.id;
}

const missing = (key: ColumnKey, r: TableRow): boolean =>
  (key === 'points' && r.item.points === null) ||
  (key === 'priority' && r.item.priority === null) ||
  (key === 'assignee' && r.item.assignee === null);

/** Stable sort on a copy. Empty values go last in both directions; ties fall back to the default order. */
export function sortRows(rows: readonly TableRow[], sort: SortState | null): TableRow[] {
  const out = [...rows];
  if (sort === null) return out.sort(defaultCompare);
  const sign = sort.dir === 'asc' ? 1 : -1;
  return out.sort((a, b) => {
    const ma = missing(sort.key, a);
    const mb = missing(sort.key, b);
    if (ma !== mb) return ma ? 1 : -1;
    return sign * compareKey(sort.key, a, b) || defaultCompare(a, b);
  });
}

/** Click on a header: a new column sorts ascending, the same column flips the direction. */
export function nextSort(cur: SortState | null, key: ColumnKey): SortState {
  if (cur !== null && cur.key === key) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: 'asc' };
}
