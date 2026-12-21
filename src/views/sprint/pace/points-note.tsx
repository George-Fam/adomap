import { Button, MessageBar, MessageBarActions, MessageBarBody } from '@fluentui/react-components';
import { pointsLevel, type PointsLevel } from '../../../domain/pace/points';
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
 * that level (when the workspace offers it). Nothing otherwise.
 */
export function PointsBanner({ ctx }: { ctx: PaceContext }) {
  const at = pointsAt(ctx);
  if (at.kind === 'here') return null;
  const set = ctx.setCardLevel;
  return (
    <MessageBar intent="info" layout="multiline" className="pace-points pace-wide">
      <MessageBarBody>
        <p className="pace-note">{`${at.note} The burndown, cumulative flow, velocity and forecast count them.`}</p>
      </MessageBarBody>
      {set && (
        <MessageBarActions>
          <Button size="small" onClick={() => set(at.level)}>
            {at.action}
          </Button>
        </MessageBarActions>
      )}
    </MessageBar>
  );
}
