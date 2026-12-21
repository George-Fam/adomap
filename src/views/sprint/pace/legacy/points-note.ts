import { pointsLevel, type PointsLevel } from '../../../../domain/pace/points';
import { h } from '../../../shared/dom';
import type { PaceChartView, PaceContext } from '../types';

/** Where the story points are, for the panel and its points charts (`pointsLevel`). */
export function pointsAt(ctx: PaceContext): PointsLevel {
  if (!ctx.usePoints) return { kind: 'here' };
  const at = pointsLevel(ctx.view.profile, ctx.view.model, ctx.view.byId.values());
  // Points below the cards: the points charts count there (`pointsInput`).
  return at.kind === 'elsewhere' && at.level > ctx.view.model.cardLevel ? { kind: 'here' } : at;
}

/**
 * A points chart drawn on its own (the MCP server's images): the note instead of a chart of zeros.
 * In the app the panel shows it once (`pointsBanner`) and leaves the points charts out. Null when the
 * chart can draw (the card level has points, or no level has: the chart's own notes apply).
 */
export function pointsElsewhere(host: HTMLElement, ctx: PaceContext): PaceChartView | null {
  const at = pointsAt(ctx);
  if (at.kind === 'here') return null;
  const p = h('p', { class: 'sprint-muted pace-note' }, at.note);
  host.append(p);
  return { destroy: () => p.remove() };
}
