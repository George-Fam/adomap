import type { ViewMode } from '../../domain/workspace';

export type ToolbarControl = 'rows' | 'cards' | 'filters';

const ALL: readonly ToolbarControl[] = ['rows', 'cards', 'filters'];

export const CONTROLS: Record<ViewMode, ReadonlySet<ToolbarControl>> = {
  overview: new Set(),
  sprint: new Set(ALL),
  rollup: new Set(ALL),
  roadmap: new Set(ALL),
  waves: new Set(ALL),
  attention: new Set(ALL.filter((c) => c !== 'rows')),
  table: new Set(ALL.filter((c) => c !== 'rows')),
};
