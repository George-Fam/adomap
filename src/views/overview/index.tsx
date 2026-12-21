import {
  Body1,
  Button,
  Caption1Strong,
  Card as FluentCard,
  CardFooter,
  CardHeader,
  Title3,
} from '@fluentui/react-components';
import { ChevronRightRegular } from '@fluentui/react-icons';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { isAppError } from '../../api/client';
import type { WorkItem } from '../../api/generated/WorkItem';
import { PACE_WORD, sprintPace, type SprintPace } from '../../domain/overview/pace';
import { defaultSprint } from '../../domain/sprintReview';
import { isDone, type ViewMode } from '../../domain/workspace';
import '../../styles/overview.css';
import type { ContentViewProps, ViewActions, ViewContext } from '../contract';
import { plural } from '../shared/format';
import { DEFAULT_STALE_DAYS } from '../attention/model';
import { overviewSignals, type Signal, type Worst } from './model';

/** What the Overview needs from the workspace besides the view contract. */
export interface OverviewOptions {
  /** Opens a view; `anchor`: the id of the part to scroll to (an Attention rule). */
  open(view: ViewMode, anchor?: string): void;
  /** The Sprint view's "Working days only" choice, for the pace verdict. */
  workingOnly: boolean;
}

const VIEW_LABEL: Partial<Record<ViewMode, string>> = {
  sprint: 'Sprint',
  blockers: 'Blockers',
  attention: 'Attention',
  rollup: 'Rollup',
};

interface CardSpec {
  key: string;
  title: string;
  view: ViewMode;
  anchor?: string;
}

/** "#12 Title, 9 days in Blocked". */
const worstText = (w: Worst): string => `Worst: #${w.item.id} ${w.item.title}, ${w.detail}`;

const Figure = ({ text, cls = '' }: { text: string; cls?: string }) => (
  <Title3 as="p" className={`ov-figure ${cls}`.trim()}>
    {text}
  </Title3>
);
const Line = ({ text, cls = '' }: { text: string; cls?: string }) => (
  <Body1 as="p" className={`ov-line ${cls}`.trim()}>
    {text}
  </Body1>
);

/**
 * A signal card: a click anywhere opens its view; the footer button is the keyboard's way there
 * (the card itself is no tab stop).
 */
function Card(props: {
  spec: CardSpec;
  empty: boolean;
  busy?: boolean;
  open: OverviewOptions['open'];
  children: ReactNode;
}) {
  const { spec, empty } = props;
  const label = VIEW_LABEL[spec.view] ?? spec.view;
  const go = (): void => props.open(spec.view, spec.anchor);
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
          // Three cards open the Attention view: each button is named after its card too.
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

/** A count card: the figure, what it counts, the worst item; or the empty or off sentence. */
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
        <Line text={p.none} cls="ov-empty" />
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

/** The pace card: the sprint running at the as-of time (as the Sprint view opens), from history. */
function PaceCard({ ctx, actions, options }: { ctx: ViewContext; actions: ViewActions; options: OverviewOptions }) {
  const sprint = useMemo(() => {
    const cardsIn = (col: number): WorkItem[] => ctx.model.groups.flatMap((g) => g.cells[col] ?? []);
    const open = ctx.model.columns.map((_, i) => cardsIn(i).some((it) => !isDone(it)));
    return defaultSprint(ctx.model.columns, ctx.asOf, open);
  }, [ctx]);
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
        <Line text="Comparing with the usual sprint…" cls="ov-sub" />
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
      <Line text={`${pace.sprint}: ${pace.status.label.toLowerCase()}`} />
      <Line text={pace.status.rest} cls="ov-sub" />
    </Card>
  );
}

/** The Overview's props: the content view's, and what it needs from the workspace. */
type OverviewProps = ContentViewProps & OverviewOptions;

export function OverviewView({ ctx, actions, open: openView, workingOnly }: OverviewProps) {
  const options: OverviewOptions = { open: openView, workingOnly };
  const { heldUp, late, stale, carriedOver, done } = useMemo(() => overviewSignals(ctx), [ctx]);
  const deps = heldUp.dependencies;
  const heldExtra =
    deps > 0
      ? `${heldUp.blocked} blocked · ${plural(deps, 'external dependency', 'external dependencies')}`
      : `${heldUp.blocked} blocked`;
  const level = ctx.profile.levels[ctx.model.cardLevel]?.name ?? 'cards';
  const pct = done.count ? Math.round((100 * done.done) / done.count) : 0;
  const doneParts = [`${done.done} of ${done.count} ${level} done`];
  if (ctx.profile.fields.points && done.points > 0) doneParts.push(`${done.donePoints} of ${done.points} points`);
  const open = options.open;
  return (
    <div className="ov">
      <div className="ov-grid">
        <PaceCard ctx={ctx} actions={actions} options={options} />
        <CountCard
          spec={{ key: 'held', title: 'Held up', view: 'blockers' }}
          sig={heldUp}
          what="open items blocked or waiting on an external dependency"
          none="Nothing blocked or waiting on an external dependency."
          extra={heldExtra}
          open={open}
        />
        <CountCard
          spec={{ key: 'late', title: 'Late', view: 'attention', anchor: 'att-lateTarget' }}
          sig={late}
          what="open items past their target date"
          none="Nothing open past its target date."
          open={open}
        />
        <CountCard
          spec={{ key: 'stale', title: 'Stale', view: 'attention', anchor: 'att-stale' }}
          sig={stale}
          what={`in progress without a change for ${plural(DEFAULT_STALE_DAYS, 'day')} or more`}
          none={`Nothing in progress has gone ${plural(DEFAULT_STALE_DAYS, 'day')} without a change.`}
          open={open}
        />
        <CountCard
          spec={{ key: 'carried', title: 'Carried over', view: 'attention', anchor: 'att-carryOver' }}
          sig={carriedOver}
          what="open items left in finished sprints"
          none="Nothing left open in finished sprints."
          open={open}
        />
        <Card spec={{ key: 'done', title: 'Done so far', view: 'rollup' }} empty={done.count === 0} open={open}>
          {done.count === 0 ? (
            <Line text={`No ${level} to count.`} cls="ov-empty" />
          ) : (
            <>
              <Figure text={`${pct}%`} />
              <Line text={doneParts.join(' · ')} />
            </>
          )}
        </Card>
      </div>
    </div>
  );
}
