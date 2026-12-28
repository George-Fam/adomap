import {
  Body1,
  Button,
  Caption1Strong,
  Card as FluentCard,
  CardFooter,
  CardHeader,
  Title3,
  Tooltip,
} from '@fluentui/react-components';
import { ChevronRightRegular } from '@fluentui/react-icons';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { isAppError } from '../../api/client';
import { formatNumber, formatTotal, isShortened } from '../../domain/pace/stats';
import { PACE_WORD, paceMeasure, sprintPace, type SprintPace } from '../../domain/overview/pace';
import { shownSprint } from '../../domain/currentSprint';
import { type ViewMode } from '../../domain/workspace';
import '../../styles/overview.css';
import type { ContentViewProps, ViewActions, ViewContext } from '../contract';
import { plural } from '../shared/format';
import { TeamNote } from '../shared/ui';
import { DEFAULT_STALE_DAYS } from '../attention/model';
import type { Snoozes } from '../attention/snooze';
import { ChangesPanel } from './changesPanel';
import { DecisionsPanel } from './decisionsPanel';
import type { MarkPlace } from './reading';
import { bothText } from '../blockers/model';
import { overviewSignals, type Signal, type Worst } from './model';

export interface OverviewOptions {
  open(view: ViewMode, filter?: string): void;
  workingOnly: boolean;
}

const VIEW_LABEL: Partial<Record<ViewMode, string>> = {
  sprint: 'Sprint',
  attention: 'Attention',
  rollup: 'Rollup',
};

interface CardSpec {
  key: string;
  title: string;
  view: ViewMode;
  filter?: string;
}

const worstText = (w: Worst): string => `Worst: #${w.item.id} ${w.item.title}, ${w.detail}`;

const Figure = ({ text, cls = '' }: { text: string; cls?: string }) => (
  <Title3 as="p" className={`ov-figure ${cls}`.trim()}>
    {text}
  </Title3>
);
function Line({ text, cls = '', exact }: { text: string; cls?: string; exact?: string | undefined }) {
  const line = (
    <Body1 as="p" className={`ov-line ${cls}`.trim()} tabIndex={exact ? 0 : undefined}>
      {text}
    </Body1>
  );
  if (!exact) return line;
  return (
    <Tooltip content={exact} relationship="description">
      {line}
    </Tooltip>
  );
}

// The card is not a tab stop; the footer button provides keyboard access without nested interactive elements.
function Card(props: {
  spec: CardSpec;
  empty: boolean;
  busy?: boolean;
  open: OverviewOptions['open'];
  children: ReactNode;
}) {
  const { spec, empty } = props;
  const label = VIEW_LABEL[spec.view] ?? spec.view;
  const go = (): void => props.open(spec.view, spec.filter);
  return (
    <FluentCard
      className={`ov-card${empty ? ' is-empty' : ''}`}
      data-card={spec.key}
      focusMode="off"
      aria-busy={props.busy ? 'true' : undefined}
      aria-label={spec.title}
      onClick={go}
    >
      <CardHeader header={<Caption1Strong className="ov-title">{spec.title}</Caption1Strong>} />
      <div className="ov-body">{props.children}</div>
      <CardFooter>
        <Button
          appearance="transparent"
          size="small"
          className="ov-link"
          icon={<ChevronRightRegular />}
          iconPosition="after"
          // Several cards open the Attention view: each button is named after its card too.
          aria-label={`Open ${label} (${spec.title})`}
          onClick={(e) => {
            e.stopPropagation();
            go();
          }}
        >
          {label}
        </Button>
      </CardFooter>
    </FluentCard>
  );
}

function CountCard(p: {
  spec: CardSpec;
  sig: Signal;
  what: string;
  none: string;
  extra?: string;
  open: OverviewOptions['open'];
}) {
  const { sig } = p;
  const empty = sig.off !== null || sig.count === 0;
  return (
    <Card spec={p.spec} empty={empty} open={p.open}>
      {sig.off !== null ? (
        <Line text={sig.off} cls="ov-empty" />
      ) : sig.count === 0 ? (
        <>
          <Line text={p.none} cls="ov-empty" />
          {p.extra && <Line text={p.extra} cls="ov-sub" />}
        </>
      ) : (
        <>
          <Figure text={String(sig.count)} />
          <Line text={p.what} />
          {p.extra && <Line text={p.extra} cls="ov-sub" />}
          {sig.worst && <Line text={worstText(sig.worst)} cls="ov-worst" />}
        </>
      )}
    </Card>
  );
}

const paceSpec: CardSpec = { key: 'pace', title: 'Sprint pace', view: 'sprint' };
const NO_SPRINT: SprintPace = { kind: 'none', sprint: null, note: 'No iterations in this project.' };

function PaceCard({ ctx, actions, options }: { ctx: ViewContext; actions: ViewActions; options: OverviewOptions }) {
  const sprint = useMemo(() => shownSprint(ctx), [ctx]);
  // With what it was computed for: a refresh, another sprint or the working days choice waits for its own.
  const key = useMemo(() => ({ ctx, workingOnly: options.workingOnly, sprint }), [ctx, options.workingOnly, sprint]);
  const [loaded, setPace] = useState<{ key: typeof key; pace: SprintPace } | null>(null);
  useEffect(() => {
    if (sprint === null) return;
    let dead = false;
    void sprintPace(
      {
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
      },
      ctx.byId.values(),
      (request) => actions.loadHistory(request).then((r) => (isAppError(r) ? null : r.snapshots)),
      options.workingOnly,
    ).then((p) => !dead && setPace({ key, pace: p }));
    return () => {
      dead = true;
    };
  }, [ctx, actions, options.workingOnly, sprint, key]);
  const pace = sprint === null ? NO_SPRINT : loaded?.key === key ? loaded.pace : null;

  if (pace === null)
    return (
      <Card spec={paceSpec} empty={false} busy open={options.open}>
        <Figure text="…" cls="ov-pending" />
        <Line text="Comparing with the usual pace…" cls="ov-sub" />
      </Card>
    );
  if (pace.kind !== 'verdict')
    return (
      <Card spec={paceSpec} empty open={options.open}>
        <Line text={pace.sprint ? `${pace.sprint}: ${pace.note}` : pace.note} cls="ov-empty" />
      </Card>
    );
  return (
    <Card spec={paceSpec} empty={false} open={options.open}>
      <Figure text={PACE_WORD[pace.status.pace]} cls={`ov-pace-${pace.status.pace}`} />
      <Line text={`${pace.sprint}: ${pace.status.label.toLowerCase()}, in ${paceMeasure(pace)}`} />
      <Line text={pace.status.rest} cls="ov-sub" />
    </Card>
  );
}

type OverviewProps = ContentViewProps &
  OverviewOptions & { team: string | null; snoozes?: Snoozes; subject: string; marks?: MarkPlace };

const NO_SNOOZES: Snoozes = {};

export function OverviewView({
  ctx,
  actions,
  team,
  open: openView,
  workingOnly,
  snoozes,
  subject,
  marks,
}: OverviewProps) {
  // Read once: snoozes change in Attention only, and leaving that view mounts this one again.
  const [asleep] = useState(snoozes ?? NO_SNOOZES);
  const options: OverviewOptions = { open: openView, workingOnly };
  const { heldUp, late, stale, done } = useMemo(() => overviewSignals(ctx), [ctx]);
  const deps = heldUp.dependencies;
  const heldExtra = [
    `${heldUp.blocked} blocked`,
    ...(deps > 0 ? [plural(deps, 'external dependency', 'external dependencies')] : []),
    ...(heldUp.both > 0 ? [bothText(heldUp.both)] : []),
  ].join(' · ');
  const level = ctx.profile.levels[ctx.model.cardLevel]?.name ?? 'cards';
  const pct = done.count ? Math.round((100 * done.done) / done.count) : 0;
  const doneParts = [`${done.done} of ${done.count} ${level} done`];
  if (ctx.profile.fields.points && done.points > 0)
    doneParts.push(
      `${formatTotal(done.donePoints)} of ${formatTotal(done.points)} points${done.level ? ` (${done.level})` : ''}`,
    );
  const exact =
    ctx.profile.fields.points && isShortened(done.points)
      ? `${formatNumber(done.donePoints)} of ${formatNumber(done.points)} points`
      : undefined;
  const open = options.open;
  return (
    <div className="ov">
      <TeamNote team={team} />
      <div className="ov-panels">
        {marks && <ChangesPanel subject={subject} ctx={ctx} place={marks} select={actions.select} />}
        <DecisionsPanel
          subject={subject}
          ctx={ctx}
          snoozes={asleep}
          select={actions.select}
          openAttention={() => openView('attention')}
        />
      </div>
      <div className="ov-grid">
        <PaceCard ctx={ctx} actions={actions} options={options} />
        <CountCard
          spec={{ key: 'held', title: 'Held up', view: 'attention', filter: 'heldUp' }}
          sig={heldUp}
          what="open items blocked or waiting on an external dependency"
          none="Nothing blocked or waiting on an external dependency."
          extra={heldExtra}
          open={open}
        />
        <CountCard
          spec={{ key: 'late', title: 'Late', view: 'attention', filter: 'late' }}
          sig={late}
          what="open items past their target date, or in an ended sprint with no target date"
          none="Nothing late among open items with a date."
          extra={
            late.undated > 0
              ? `${plural(late.undated, 'open item has', 'open items have')} no date to check`
              : undefined
          }
          open={open}
        />
        <CountCard
          spec={{ key: 'stale', title: 'Stale', view: 'attention', filter: 'stale' }}
          sig={stale}
          what={`in progress without a change for ${plural(DEFAULT_STALE_DAYS, 'day')} or more`}
          none={`Nothing in progress has gone ${plural(DEFAULT_STALE_DAYS, 'day')} without a change.`}
          open={open}
        />
        <Card spec={{ key: 'done', title: 'Done so far', view: 'rollup' }} empty={done.count === 0} open={open}>
          {done.count === 0 ? (
            <Line text={`No ${level} to count.`} cls="ov-empty" />
          ) : (
            <>
              <Figure text={`${pct}%`} />
              <Line text={doneParts.join(' · ')} exact={exact} />
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
