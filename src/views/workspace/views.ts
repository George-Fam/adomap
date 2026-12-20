import type { ViewMode } from '../../domain/workspace';

/** The muted line beside the view's controls: what the view is for (#136). */
export const PURPOSE: Record<ViewMode, string> = {
  overview: 'Where the project stands, at a glance',
  sprint: 'How the sprint is going, and what it left open',
  rollup: 'How far along each part of the work is',
  roadmap: 'When each piece of work is planned, sprint by sprint',
  map: 'What is planned in which sprint, and what depends on what',
  waves: 'What can start now, and what waits on what',
  attention: 'What needs action this week',
  blockers: 'What is blocked or waiting, and what it holds up',
  table: 'Every item, to sort, search and look up',
};

/** The toolbar controls a view may use. */
export type ToolbarControl = 'rows' | 'cards' | 'filters' | 'rowsMenu' | 'totals';

const ALL: readonly ToolbarControl[] = ['rows', 'cards', 'filters', 'totals'];

/**
 * The toolbar controls each view uses. The others are hidden, not disabled, and keep their values
 * (#136). The Overview uses none; Table, Attention and Blockers have no Rows; the rows menu is the
 * Map's.
 */
export const CONTROLS: Record<ViewMode, ReadonlySet<ToolbarControl>> = {
  overview: new Set(),
  sprint: new Set(ALL),
  rollup: new Set(ALL),
  roadmap: new Set(ALL),
  map: new Set([...ALL, 'rowsMenu']),
  waves: new Set(ALL),
  attention: new Set(ALL.filter((c) => c !== 'rows')),
  blockers: new Set(ALL.filter((c) => c !== 'rows')),
  table: new Set(ALL.filter((c) => c !== 'rows')),
};
