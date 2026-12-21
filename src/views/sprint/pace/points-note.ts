import { pointsLevel, type PointsLevel } from '../../../domain/pace/points';
import { button, h } from '../../shared/dom';
import type { PaceContext } from './types';

/** Where the story points are, for the panel and its points charts (`pointsLevel`). */
export function pointsAt(ctx: PaceContext): PointsLevel {
  if (!ctx.usePoints) return { kind: 'here' };
  const at = pointsLevel(ctx.view.profile, ctx.view.model, ctx.view.byId.values());
  // Points below the cards: the points charts count there (`pointsInput`).
  return at.kind === 'elsewhere' && at.level > ctx.view.model.cardLevel ? { kind: 'here' } : at;
}

/**
 * The Pace panel's note, once above its charts, when the card level's items have no story points but
 * another level's do: both named, the points charts it leaves out, and a button that sets Cards to
 * that level (when the workspace offers it). Null otherwise.
 */
export function pointsBanner(ctx: PaceContext): HTMLElement | null {
  const at = pointsAt(ctx);
  if (at.kind === 'here') return null;
  const box = h(
    'div',
    { class: 'pace-points pace-wide', role: 'status' },
    h('p', { class: 'pace-note' }, `${at.note} The burndown, cumulative flow, velocity and forecast count them.`),
  );
  const set = ctx.setCardLevel;
  if (set) box.append(button(at.action, () => set(at.level), 'chart-toggle pace-switch'));
  return box;
}
