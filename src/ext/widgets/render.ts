/**
 * What the widgets show, without the DOM (`view.tsx` draws it): the sizes, the body of the widget's
 * kind, and the footer's text.
 */
import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { Summary } from '../../domain/sprintReview';
import { plural } from '../../views/shared/format';
import { heldUp, sprintSummary, type HeldUp, type WidgetView } from './model';
import type { WidgetKind } from './settings';

/** Where the user sets adomap up; the widgets only read what the hub saved. */
export const SETUP_TEXT = 'Set up adomap first: open Boards → adomap.';

/** The fixed sizes, in dashboard cells; `vss-extension.json` declares the same `supportedSizes`. */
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

/** A dashboard cell and the gap between cells, in px (`WidgetSizeConverter` of the extension API). */
export const CELL_PX = 160;
export const GAP_PX = 10;

/** The pixel size of a widget `span` cells wide or high. */
export function spanPx(span: number): number {
  return span * CELL_PX + (span - 1) * GAP_PX;
}

/** "Atlas Team · 4 min ago": the scope and how old the data is. */
export function footText(team: string, fetchedAt: number, nowSecs: number): string {
  const mins = Math.max(0, Math.floor((nowSecs - fetchedAt) / 60));
  const age = mins < 1 ? 'just now' : mins < 60 ? `${mins} min ago` : `${plural(Math.floor(mins / 60), 'hour')} ago`;
  return `${team || 'Project'} · ${age}`;
}

export interface RenderDeps {
  /** History of the widget's team; never rejects. Taken in turns with the other widgets. */
  history(request: HistoryRequest): Promise<HistoryResult | AppError>;
  openItem(id: number): void;
}

/** What a widget shows in its body (`view.tsx`). */
export type WidgetBody =
  | { kind: 'message'; text: string; tone: 'info' | 'error' }
  | { kind: 'summary'; view: WidgetView; sprint: number; summary: Summary }
  | { kind: 'burndown'; view: WidgetView; sprint: number; deps: RenderDeps }
  | { kind: 'heldup'; view: WidgetView; held: HeldUp; deps: RenderDeps };

export const message = (text: string, tone: 'info' | 'error' = 'info'): WidgetBody => ({ kind: 'message', text, tone });

/** The body of `kind` for `view`: a message when there is nothing to draw. */
export function widgetBody(kind: WidgetKind, view: WidgetView, deps: RenderDeps): WidgetBody {
  if (kind === 'heldup') {
    const held = heldUp(view.ctx);
    if (!held.hasBlocked && !held.hasDeps) {
      return message(
        'Mark which states mean blocked and which types are external dependencies in Boards → adomap → Profile.',
      );
    }
    return { kind, view, held, deps };
  }
  const cur = sprintSummary(view);
  if (!cur) return message('No sprints for this team.');
  if (kind === 'summary') return { kind, view, sprint: cur.sprint, summary: cur.summary };
  return { kind, view, sprint: cur.sprint, deps };
}

/** The smallest burndown plot drawn, in px; below it the chart is cut rather than squashed. */
export const MIN_PLOT_PX = 90;
/** Height in px around the burndown's plot: title, sprint line, legend, status line, footer, padding. */
export const RESERVED_PX = 128;
