import { Link, Subtitle2, Tooltip } from '@fluentui/react-components';
import { ChevronRightRegular } from '@fluentui/react-icons';
import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import { isAppError } from '../../api/client';
import { criticalPathLate, sprintPace, type SprintPace } from '../../domain/overview/pace';
import { shownSprint } from '../../domain/currentSprint';
import { type ViewMode } from '../../domain/workspace';
import '../../styles/overview.css';
import type { ContentViewProps, ViewActions, ViewContext } from '../contract';
import { TeamNote } from '../shared/ui';
import type { Snoozes } from '../attention/snooze';
import { ChangesPanel } from './changesPanel';
import { DecisionsPanel } from './decisionsPanel';
import type { MarkPlace } from './reading';
import { CRITICAL_LATE, PACE_NAME, paceRow, statusRows, type StatusRow } from './status';

export interface OverviewOptions {
  open(view: ViewMode, filter?: string): void;
  workingOnly: boolean;
}

const TARGET: Record<StatusRow['key'], { view: ViewMode; label: string; filter?: string }> = {
  pace: { view: 'sprint', label: 'Sprint' },
  held: { view: 'attention', label: 'Attention', filter: 'heldUp' },
  late: { view: 'attention', label: 'Attention', filter: 'late' },
  stale: { view: 'attention', label: 'Attention', filter: 'stale' },
  done: { view: 'rollup', label: 'Rollup' },
};

// The link covers the whole row (overview.css), so the row is one tab stop and one click target.
function Row(props: { row: StatusRow; busy?: boolean; open: OverviewOptions['open']; children?: ReactNode }) {
  const { key, name, main, line, more, exact } = props.row;
  const { view, label, filter } = TARGET[key];
  const small = more && (
    <p className="ov-muted" tabIndex={exact ? 0 : undefined}>
      {more}
    </p>
  );
  return (
    <li className="ov-row" data-row={key} aria-busy={props.busy ? 'true' : undefined}>
      <h3 className="ov-name">{name}</h3>
      <div className="ov-what">
        <p className="ov-main">{main}</p>
        <p>{line}</p>
        {small && exact ? (
          <Tooltip content={exact} relationship="description">
            {small}
          </Tooltip>
        ) : (
          small
        )}
        {props.children}
      </div>
      <Link
        as="button"
        className="ov-go"
        aria-label={`Open ${label} (${name})`}
        onClick={() => props.open(view, filter)}
      >
        {label}
        <ChevronRightRegular />
      </Link>
    </li>
  );
}

const NO_SPRINT: SprintPace = { kind: 'none', sprint: null, note: 'No iterations in this project.' };
const PENDING: StatusRow = { key: 'pace', name: PACE_NAME, main: '…', line: 'Comparing with the usual pace…' };

function PaceRow({ ctx, actions, options }: { ctx: ViewContext; actions: ViewActions; options: OverviewOptions }) {
  const sprint = useMemo(() => shownSprint(ctx), [ctx]);
  // With what it was computed for: a refresh, another sprint or the working days choice waits for its own.
  const key = useMemo(() => ({ ctx, workingOnly: options.workingOnly, sprint }), [ctx, options.workingOnly, sprint]);
  const [loaded, setPace] = useState<{ key: typeof key; pace: SprintPace; pathLate: boolean } | null>(null);
  useEffect(() => {
    if (sprint === null) return;
    let dead = false;
    const cards = {
      model: ctx.model,
      profile: ctx.profile,
      links: ctx.links,
      asOf: ctx.asOf,
      calendar: ctx.calendar,
      sprint,
      usePoints: ctx.profile.fields.points !== null,
      visible: () => true,
      teams: ctx.forecastTeams,
      team: ctx.team,
      units: ctx.units,
    };
    void sprintPace(
      cards,
      ctx.byId.values(),
      (request) => actions.loadHistory(request).then((r) => (isAppError(r) ? null : r.snapshots)),
      options.workingOnly,
    ).then((pace) => !dead && setPace({ key, pace, pathLate: criticalPathLate(cards) }));
    return () => {
      dead = true;
    };
  }, [ctx, actions, options.workingOnly, sprint, key]);
  const now = loaded?.key === key ? loaded : null;
  if (sprint === null) return <Row row={paceRow(NO_SPRINT)} open={options.open} />;
  if (now === null) return <Row row={PENDING} busy open={options.open} />;
  return (
    <Row row={paceRow(now.pace)} open={options.open}>
      {now.pathLate && (
        <p>
          <Link
            as="button"
            className="ov-path"
            aria-label={`${CRITICAL_LATE}: open Sprint`}
            onClick={() => options.open('sprint')}
          >
            {CRITICAL_LATE}
          </Link>
        </p>
      )}
    </Row>
  );
}

type OverviewProps = ContentViewProps &
  OverviewOptions & { team: string | null; snoozes?: Snoozes; subject: string; marks?: MarkPlace };

const NO_SNOOZES: Snoozes = {};

export function OverviewView({ ctx, actions, team, open, workingOnly, snoozes, subject, marks }: OverviewProps) {
  // Read once: snoozes change in Attention only, and leaving that view mounts this one again.
  const [asleep] = useState(snoozes ?? NO_SNOOZES);
  const rows = useMemo(() => statusRows(ctx), [ctx]);
  const title = useId();
  return (
    <div className="ov">
      <TeamNote team={team} />
      <div className="ov-columns">
        <section aria-labelledby={title}>
          <div className="ov-panel-head">
            <Subtitle2 as="h2" id={title}>
              Status
            </Subtitle2>
          </div>
          <ul className="ov-rows">
            <PaceRow ctx={ctx} actions={actions} options={{ open, workingOnly }} />
            {rows.map((row) => (
              <Row key={row.key} row={row} open={open} />
            ))}
          </ul>
        </section>
        <div className="ov-side">
          <DecisionsPanel
            subject={subject}
            ctx={ctx}
            snoozes={asleep}
            select={actions.select}
            openAttention={() => open('attention')}
          />
          {marks && <ChangesPanel subject={subject} ctx={ctx} place={marks} select={actions.select} />}
        </div>
      </div>
    </div>
  );
}
