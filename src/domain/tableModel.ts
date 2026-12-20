/** The Table view's rows and columns, shared by the view and the CSV export. No DOM. */
import type { Profile } from '../api/generated/Profile';
import type { WorkItem } from '../api/generated/WorkItem';
import type { MapModel } from './mapModel';
import { cardRows, type Links } from './workspace';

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

/** Short label of a card's dependency wave: `W1`, `Cycle` (on a cycle) or `After cycle` (behind one). */
export function waveLabel(r: { wave: number | null; inCycle: boolean }): string {
  if (r.wave !== null) return `W${r.wave + 1}`;
  return r.inCycle ? 'Cycle' : 'After cycle';
}

/** One row per card of the model, in the model's order. */
export function tableRows(model: MapModel, links: Links): TableRow[] {
  const cycleIds = new Set(model.cycles.flat());
  return cardRows(model).map((c) => ({
    item: c.item,
    groupTitle: c.group?.title ?? 'Ungrouped',
    groupIndex: model.groups.findIndex((g) => g.item === c.group),
    column: c.column,
    columnName: model.columns[c.column]?.name ?? '',
    wave: model.waves?.get(c.item.id) ?? null,
    inCycle: cycleIds.has(c.item.id),
    waits: links.before.get(c.item.id) ?? [],
  }));
}

export interface TableColumn {
  key: ColumnKey;
  label: string;
}

/** The columns the Table view shows, in order. */
export function tableColumns(model: MapModel, profile: Profile): TableColumn[] {
  const columns: TableColumn[] = [
    { key: 'id', label: 'ID' },
    { key: 'title', label: 'Title' },
    { key: 'type', label: 'Type' },
    { key: 'group', label: profile.levels[model.groupLevel]?.name ?? 'Group' },
    { key: 'state', label: 'State' },
    { key: 'iteration', label: 'Iteration' },
    { key: 'assignee', label: 'Assignee' },
  ];
  if (profile.fields.points) columns.push({ key: 'points', label: 'Points' });
  if (profile.fields.priority) columns.push({ key: 'priority', label: 'Priority' });
  if (model.waves !== null) columns.push({ key: 'wave', label: 'Wave' });
  columns.push({ key: 'waits', label: 'Waits on' });
  return columns;
}

/** What a cell shows, as text (the id and the state included). */
export function cellText(r: TableRow, key: ColumnKey): string {
  switch (key) {
    case 'id':
      return String(r.item.id);
    case 'title':
      return r.item.title;
    case 'type':
      return r.item.item_type;
    case 'group':
      return r.groupTitle;
    case 'state':
      return r.item.state;
    case 'iteration':
      return r.columnName;
    case 'assignee':
      return r.item.assignee ?? '';
    case 'points':
      return r.item.points === null ? '' : String(r.item.points);
    case 'priority':
      return r.item.priority === null ? '' : String(r.item.priority);
    case 'wave':
      return waveLabel(r);
    case 'waits':
      return r.waits.map((p) => `#${p}`).join(', ');
  }
}
