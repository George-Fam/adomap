import type { ComponentType, ReactElement } from 'react';
import type { AppError } from '../../../api/generated/AppError';
import type { HistoryRequest } from '../../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../../api/generated/HistoryResult';
import type { PaceInput } from '../../../domain/pace/input';
import { pointedInput } from '../../../domain/pace/points';
import type { ViewActions, ViewContext } from '../../contract';
import type { Overlay } from './overlays';

/** What a pace chart gets from the Sprint view. Rebuilt on each render of the view. */
export interface PaceContext {
  /** The workspace's context: model (columns are the sprints), profile, items, links, `asOf`. */
  view: ViewContext;
  /** The selected sprint: an index into `view.model.columns`. */
  sprint: number;
  /** Story points when the profile names a points field, else item counts. */
  usePoints: boolean;
  /** The Sprint view's current filters (search, status, priority...). */
  visible: (id: number) => boolean;
  /** Open another sprint in the Sprint view (an index into `view.model.columns`), as its picker does. */
  selectSprint(index: number): void;
  /** Select a card or open it on the server. */
  actions: Pick<ViewActions, 'select' | 'openItem'>;
  /**
   * Set the workspace's Cards to another level (an index into `view.profile.levels`), as its Cards
   * choice does: the panel offers it when the card level has no story points. Absent without a
   * workspace (the MCP server's images): the note only.
   */
  setCardLevel?(level: number): void;
  /**
   * History snapshots of the active project (`Client.history`), or the failure; never rejects.
   * Answers to the same request are shared for the life of the Sprint view (until the next data
   * update), so charts may ask for what they need without coordinating.
   */
  history(request: HistoryRequest): Promise<HistoryResult | AppError>;
  /** Pace panel and chart preferences scoped to the Sprint view. Absent in headless or panel-forecast mode. */
  prefs?: PacePrefs;
  /**
   * Drawing without a page layout (the MCP server's images): each chart's outer width in px
   * instead of its container's, the burndown's "Working days only" switch and its overlays. Absent in the app.
   * The dashboard widgets draw this way too, in their fixed size: `height` is then the burndown's plot
   * height in px (default 260).
   */
  headless?: { width: number; workingOnly: boolean; overlays?: readonly Overlay[]; height?: number };
}

/** Per-view Pace preferences and change callbacks, owned by the Sprint view. */
export interface PacePrefs {
  readonly open: boolean;
  onOpenChange(open: boolean): void;
  readonly teamsOpen: boolean;
  onTeamsOpenChange(open: boolean): void;
  readonly workingOnly: boolean;
  toggleWorkingOnly(source: Element | null): void;
  onWorkingOnlyChange(listener: (source: Element | null) => void): () => void;
  readonly overlays: ReadonlySet<Overlay>;
  toggleOverlay(overlay: Overlay): void;
}

/** The pure part of the context, for the calculations in `domain/pace/`. */
export function paceInput(ctx: PaceContext): PaceInput {
  const { model, profile, links, asOf, calendar, forecastTeams, team } = ctx.view;
  return {
    model,
    profile,
    links,
    asOf,
    calendar,
    sprint: ctx.sprint,
    usePoints: ctx.usePoints,
    visible: ctx.visible,
    teams: forecastTeams,
    team,
  };
}

/**
 * `paceInput` for the charts that count story points (burndown, cumulative flow, velocity,
 * forecast): on the level below the cards that carries them when the cards have none (`pointedInput`).
 */
export function pointsInput(ctx: PaceContext): PaceInput {
  return pointedInput(paceInput(ctx), ctx.view.byId.values());
}

/** `ctx` drawn `width` px wide without a page layout (an image). */
export function withWidth(ctx: PaceContext, width: number): PaceContext {
  return { ...ctx, headless: { workingOnly: false, ...ctx.headless, width } };
}

/** A rendered chart (transition only: the charts not converted to React yet). */
export interface PaceChartView {
  /** Remove listeners and timers; ignore history answers that arrive later. */
  destroy(): void;
}

/**
 * One chart of the Pace panel: a file in `views/sprint/pace/`, listed once in `CHARTS`
 * (`pace/index.ts`). The panel gives it a titled region and renders it only while the panel is
 * open.
 */
export interface PaceChart {
  /** Stable id, lowercase with dashes (`sprint-burndown`): the region's DOM id and test hook. */
  id: string;
  /** Shown as the region's heading. */
  title: string;
  /** Takes the panel's full width when it shows two columns (charts with a time axis or long rows). */
  wide?: boolean;
  /**
   * Counts story points: the panel leaves it out when the card level has none and another level has
   * (it says so once, above the charts).
   */
  points?: boolean;
  /** The chart, drawn by the Pace panel. May load history first. */
  View?: ComponentType<{ ctx: PaceContext }>;
  /**
   * Loads what the chart needs (`ctx.headless` set), then gives its tree for an outer width in px,
   * rendered synchronously to a string (the MCP server's images).
   */
  image?(ctx: PaceContext): Promise<(width: number) => ReactElement>;
  /** The class of the chart's container (`burndown`), for the image's CSS too. */
  hostClass?: string;
  /**
   * Transition only, for the charts not converted to React yet: draws into `container` (empty,
   * owned by the chart until `destroy`). May load history first.
   */
  render?(container: HTMLElement, ctx: PaceContext): PaceChartView;
}
