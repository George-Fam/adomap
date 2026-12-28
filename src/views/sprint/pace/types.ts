import type { ComponentType, ReactElement } from 'react';
import type { AppError } from '../../../api/generated/AppError';
import type { HistoryRequest } from '../../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../../api/generated/HistoryResult';
import type { PaceInput } from '../../../domain/pace/input';
import { unitOf, type BurndownUnit } from '../../../domain/pace/unit';
import { countedInput } from '../../../domain/pace/points';
import type { ViewActions, ViewContext } from '../../contract';
import type { Overlay } from './overlays';

export interface PaceContext {
  view: ViewContext;
  sprint: number;
  usePoints: boolean;
  visible: (id: number) => boolean;
  selectSprint(index: number): void;
  actions: Pick<ViewActions, 'select' | 'openItem' | 'setTeamUnit'>;
  // Never rejects; answers to the same request are cached and shared until the next data update.
  history(request: HistoryRequest): Promise<HistoryResult | AppError>;
  prefs?: PacePrefs;
  headless?: {
    width: number;
    workingOnly: boolean;
    overlays?: readonly Overlay[];
    height?: number;
    unit?: BurndownUnit;
  };
}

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
  // Null follows the team's unit.
  readonly unit: BurndownUnit | null;
  setUnit(unit: BurndownUnit | null): void;
  onUnitChange(listener: () => void): () => void;
}

export function paceInput(ctx: PaceContext): PaceInput {
  const { model, profile, links, asOf, calendar, forecastTeams, team, units } = ctx.view;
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
    units,
  };
}

export const paceUnit = (ctx: PaceContext): BurndownUnit => unitOf(paceInput(ctx));

export function countedPace(ctx: PaceContext): PaceInput {
  return countedInput(paceInput(ctx), ctx.view.byId.values());
}

export function withWidth(ctx: PaceContext, width: number): PaceContext {
  return { ...ctx, headless: { workingOnly: false, ...ctx.headless, width } };
}

// Registered in CHARTS (pace/index.tsx); View mounts only while the Sprint charts panel is open.
export interface PaceChart {
  // Used as the region's DOM id and test hook.
  id: string;
  title: string;
  wide?: boolean;
  View: ComponentType<{ ctx: PaceContext }>;
  // Preloads data so the returned render function can run synchronously for MCP images.
  image(ctx: PaceContext): Promise<(width: number) => ReactElement>;
  hostClass?: string;
}
