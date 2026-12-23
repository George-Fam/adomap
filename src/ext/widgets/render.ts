import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Summary } from '../../domain/sprintReview';
import { plural } from '../../views/shared/format';
import { heldUp, sprintSummary, type HeldUp, type WidgetView } from './model';
import type { WidgetConfig, WidgetKind } from './settings';

export const SETUP_TEXT = 'Set up adomap first: open Boards → adomap.';

// Must stay in sync with supportedSizes in extension/vss-extension.json.
export const SIZES: Record<WidgetKind, ReadonlyArray<{ columnSpan: number; rowSpan: number }>> = {
  burndown: [
    { columnSpan: 3, rowSpan: 2 },
    { columnSpan: 4, rowSpan: 2 },
    { columnSpan: 4, rowSpan: 3 },
  ],
  summary: [
    { columnSpan: 2, rowSpan: 1 },
    { columnSpan: 3, rowSpan: 1 },
    { columnSpan: 4, rowSpan: 1 },
  ],
  heldup: [
    { columnSpan: 1, rowSpan: 1 },
    { columnSpan: 2, rowSpan: 1 },
  ],
};

// Azure DevOps dashboard grid cell and gap dimensions (WidgetSizeConverter).
export const CELL_PX = 160;
export const GAP_PX = 10;

export function spanPx(span: number): number {
  return span * CELL_PX + (span - 1) * GAP_PX;
}

export const defaultProfileText = (name: string): string =>
  `This project uses the default profile of the collection, "${name}".`;

export function footText(team: string, fetchedAt: number, nowSecs: number, defaultProfile = false): string {
  const mins = Math.max(0, Math.floor((nowSecs - fetchedAt) / 60));
  const age = mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : `${plural(Math.floor(mins / 60), 'hour')} ago`;
  return `${team || 'Project'} · ${age}${defaultProfile ? ' · default profile' : ''}`;
}

export interface RenderDeps {
  // Never rejects (returns AppError on failure) and is serialized across widgets.
  history(request: HistoryRequest): Promise<HistoryResult | AppError>;
  openItem(id: number): void;
}

export type WidgetBody =
  | { kind: 'message'; text: string; tone: 'info' | 'error' }
  | { kind: 'summary'; view: WidgetView; sprint: number; summary: Summary }
  | { kind: 'burndown'; view: WidgetView; sprint: number; unit: WidgetConfig['unit']; deps: RenderDeps }
  | { kind: 'heldup'; view: WidgetView; held: HeldUp; deps: RenderDeps };

export const message = (text: string, tone: 'info' | 'error' = 'info'): WidgetBody => ({ kind: 'message', text, tone });

export function widgetBody(
  kind: WidgetKind,
  view: WidgetView,
  deps: RenderDeps,
  unit?: WidgetConfig['unit'],
): WidgetBody {
  if (kind === 'heldup') {
    const held = heldUp(view.ctx);
    if (!held.hasBlocked && !held.hasDeps) {
      return message('Set blocked states or external dependency types in Boards → adomap → Profile.');
    }
    return { kind, view, held, deps };
  }
  const cur = sprintSummary(view);
  if (!cur) return message('No sprints for this team.');
  if (kind === 'summary') return { kind, view, sprint: cur.sprint, summary: cur.summary };
  return { kind, view, sprint: cur.sprint, unit, deps };
}

// Below this height the chart clips rather than squashing.
export const MIN_PLOT_PX = 90;
// Chrome height around the burndown plot (title, sprint line, legend, status, footer, padding).
export const RESERVED_PX = 128;
