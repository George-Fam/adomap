import type { Profile } from '../../api/generated/Profile';
import type { StateCategory } from '../../api/generated/StateCategory';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { ColumnKey, TableRow } from '../../domain/tableModel';
import { isBlocked, isDone } from '../../domain/workspace';

export type { ColumnKey, TableRow };

export type SortDir = 'asc' | 'desc';
export interface SortState {
  key: ColumnKey;
  dir: SortDir;
}

// Order: numbered waves, then cycle members, then cards behind a cycle.
function waveKey(r: TableRow): number {
  if (r.wave !== null) return r.wave;
  return r.inCycle ? Number.MAX_SAFE_INTEGER - 1 : Number.MAX_SAFE_INTEGER;
}

const text = (a: string, b: string): number => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' });

// The State column starts with what needs action and ends with finished work; blocked (rank 0) comes first.
const STATE_RANK: Record<StateCategory, number> = {
  in_progress: 1,
  resolved: 2,
  proposed: 3,
  completed: 4,
  removed: 5,
};

// A finished item with a leftover blocked flag is finished, as in the sprint summary.
const stateRank = (it: WorkItem, profile: Profile | undefined): number =>
  profile !== undefined && !isDone(it) && isBlocked(it, profile) ? 0 : STATE_RANK[it.state_category];

function compareKey(key: ColumnKey, a: TableRow, b: TableRow, profile: Profile | undefined): number {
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
      return stateRank(a.item, profile) - stateRank(b.item, profile) || text(a.item.state, b.item.state);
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

export function defaultCompare(a: TableRow, b: TableRow): number {
  return a.groupIndex - b.groupIndex || a.column - b.column || waveKey(a) - waveKey(b) || a.item.id - b.item.id;
}

const missing = (key: ColumnKey, r: TableRow): boolean =>
  (key === 'points' && r.item.points === null) ||
  (key === 'priority' && r.item.priority === null) ||
  (key === 'assignee' && r.item.assignee === null);

// `profile` says which states are blocked, for the State column.
export function sortRows(rows: readonly TableRow[], sort: SortState | null, profile?: Profile): TableRow[] {
  const out = [...rows];
  if (sort === null) return out.sort(defaultCompare);
  const sign = sort.dir === 'asc' ? 1 : -1;
  return out.sort((a, b) => {
    const ma = missing(sort.key, a);
    const mb = missing(sort.key, b);
    if (ma !== mb) return ma ? 1 : -1;
    return sign * compareKey(sort.key, a, b, profile) || defaultCompare(a, b);
  });
}

export function nextSort(cur: SortState | null, key: ColumnKey): SortState {
  if (cur !== null && cur.key === key) return { key, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: 'asc' };
}
