import type { Profile } from '../../api/generated/Profile';
import { Button, Tooltip } from '@fluentui/react-components';
import '../../styles/app.css';
import { bothText } from '../../views/blockers/model';
import { StateBadge } from '../../views/shared/ui';
import type { HeldUp } from './model';
import type { RenderDeps } from './render';

export function HeldUpBody({ held, profile, deps }: { held: HeldUp; profile: Profile; deps: RenderDeps }) {
  const total = held.count;
  const parts = [
    held.hasBlocked && `${held.blocked} blocked`,
    held.hasDeps && `${held.deps} open external dependenc${held.deps === 1 ? 'y' : 'ies'}`,
    held.both > 0 && bothText(held.both),
  ].filter((p): p is string => typeof p === 'string');
  const w = held.worst;
  const lead = w?.kind === 'blocked' ? 'Worst blocked' : 'Worst dependency';
  return (
    <>
      <p className="aw-count">
        <span className="aw-count-n" aria-hidden="true">
          {total}
        </span>
        <span className="aw-count-label" aria-hidden="true">
          held up
        </span>
        <span className="sr-only">{`${total} held up: ${parts.join(', ')}`}</span>
      </p>
      <p className="aw-split">{parts.join(' · ')}</p>
      {w ? (
        <Tooltip content={`${lead}: #${w.item.id} ${w.item.title}. Select to open.`} relationship="description">
          <Button className="aw-worst" appearance="outline" onClick={() => deps.openItem(w.item.id)}>
            <span className="aw-worst-lead">{lead}</span>
            <span className="aw-worst-title">{`#${w.item.id} ${w.item.title}`}</span>
            <span className="aw-worst-meta">
              <StateBadge item={w.item} profile={profile} />
              {w.age !== null ? ` ${w.age} d` : ''}
              {w.waiting > 0 ? ` · holds up ${w.waiting}` : ''}
            </span>
          </Button>
        </Tooltip>
      ) : (
        total === 0 && <p className="aw-split">Nothing is held up.</p>
      )}
    </>
  );
}
