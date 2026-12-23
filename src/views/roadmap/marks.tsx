import { Badge, Caption1, type BadgeProps } from '@fluentui/react-components';
import type { ReactNode } from 'react';
import type { MapModel } from '../../domain/mapModel';
import { waveLabel } from '../shared/format';

export type WaveBadges = (id: number) => ReactNode;

export function waveBadges(model: Pick<MapModel, 'waves' | 'cycles'>): WaveBadges {
  const { waves } = model;
  if (!waves) return () => null;
  const inCycle = new Set(model.cycles.flat());
  return (id) => {
    const wave = waves.get(id) ?? null;
    const cycle = inCycle.has(id);
    const [color, title]: [BadgeProps['color'], string] = cycle
      ? ['danger', 'Part of a dependency cycle']
      : wave === null
        ? ['warning', 'Depends on a dependency cycle; no wave']
        : ['informative', `Wave ${wave + 1}`];
    return (
      <Badge appearance="tint" shape="rounded" size="small" color={color} className="rm-wave" title={title}>
        {waveLabel({ wave, inCycle: cycle })}
      </Badge>
    );
  };
}

export function BlockedMark() {
  return (
    <svg className="rm-blocked-icon" viewBox="0 0 12 12" width={14} height={14} role="img" aria-label="Blocked">
      <polygon
        className="rm-blocked-sign"
        points="3.5,0.5 8.5,0.5 11.5,3.5 11.5,8.5 8.5,11.5 3.5,11.5 0.5,8.5 0.5,3.5"
      />
      <rect className="rm-blocked-bar" x={3} y={5} width={6} height={2} rx={0.5} />
    </svg>
  );
}

export function TargetLegend({ after }: { after: boolean }) {
  return (
    <span className="rm-count rm-legend">
      <span>
        <i className="rm-target rm-key" aria-hidden="true" />
        Target date
      </span>
      <span>
        <i className="rm-target rm-byend rm-key" aria-hidden="true" />
        End of sprint
      </span>
      {after && (
        <span>
          <i className="rm-target rm-after rm-key" aria-hidden="true" />
          After the last sprint
        </span>
      )}
    </span>
  );
}

export function UnknownTargets({ n }: { n: number }) {
  if (n === 0) return null;
  return (
    <Caption1 className="rm-count" title="Open cards shown here with no target date and no sprint with known dates">
      {`${n} cannot be assessed`}
    </Caption1>
  );
}

export function UndatedNote({ planned }: { planned: boolean }) {
  return (
    <Caption1 className="rm-count">
      {planned
        ? 'Columns show iteration order, not time. Set start and finish dates in Azure DevOps for a timeline.'
        : 'No card is in an iteration; all cards appear in Unplanned.'}
    </Caption1>
  );
}
