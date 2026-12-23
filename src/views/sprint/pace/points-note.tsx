import { Button, MessageBar, MessageBarActions, MessageBarBody } from '@fluentui/react-components';
import { pointsLevel, type PointsLevel } from '../../../domain/pace/points';
import { paceUnit, type PaceContext } from './types';

export function pointsAt(ctx: PaceContext): PointsLevel {
  if (paceUnit(ctx) === 'count') return { kind: 'here' };
  const at = pointsLevel(ctx.view.profile, ctx.view.model, ctx.view.byId.values());
  // Points below the cards: the points charts count there (`pointsInput`).
  return at.kind === 'elsewhere' && at.level > ctx.view.model.cardLevel ? { kind: 'here' } : at;
}

export function PointsBanner({ ctx }: { ctx: PaceContext }) {
  const at = pointsAt(ctx);
  if (at.kind === 'here') return null;
  const set = ctx.setCardLevel;
  return (
    <MessageBar intent="info" layout="multiline" className="pace-points pace-wide">
      <MessageBarBody>
        <p className="pace-note">{`${at.note} The cumulative flow, velocity and forecast charts use points.`}</p>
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
