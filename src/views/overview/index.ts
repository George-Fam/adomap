import { isAppError } from '../../api/client';
import type { WorkItem } from '../../api/generated/WorkItem';
import { PACE_WORD, sprintPace, type SprintPace } from '../../domain/overview/pace';
import { defaultSprint } from '../../domain/sprintReview';
import { isDone, type ViewMode } from '../../domain/workspace';
import '../../styles/overview.css';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { h } from '../shared/dom';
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

/**
 * The Overview (#136): six signals, each a card computed by the view it opens: sprint pace, held
 * up, late, stale, carried over, done so far. Two columns when wide, one when narrow (container
 * query in overview.css). The toolbar filters do not apply.
 */
export function renderOverview(
  container: HTMLElement,
  ctx: ViewContext,
  actions: ViewActions,
  options: OverviewOptions,
): ContentView {
  const s = overviewSignals(ctx);
  let dead = false;

  function card(spec: CardSpec, body: Node[], empty: boolean): HTMLButtonElement {
    const b = h(
      'button',
      { type: 'button', class: `ov-card${empty ? ' is-empty' : ''}`, 'data-card': spec.key },
      h('span', { class: 'ov-title' }, spec.title),
      ...body,
      h('span', { class: 'ov-link', 'aria-hidden': 'true' }, `${VIEW_LABEL[spec.view] ?? spec.view} ›`),
    );
    b.title = `Open ${VIEW_LABEL[spec.view] ?? spec.view}`;
    b.addEventListener('click', () => options.open(spec.view, spec.anchor));
    return b;
  }

  const figure = (text: string, cls = ''): HTMLElement => h('span', { class: `ov-figure ${cls}`.trim() }, text);
  const line = (text: string, cls = ''): HTMLElement => h('span', { class: `ov-line ${cls}`.trim() }, text);

  /** A count card: the figure, what it counts, the worst item; or the empty or off sentence. */
  function countCard(spec: CardSpec, sig: Signal, what: string, none: string, extra?: string): HTMLButtonElement {
    if (sig.off !== null) return card(spec, [line(sig.off, 'ov-empty')], true);
    if (sig.count === 0) return card(spec, [line(none, 'ov-empty')], true);
    const body: Node[] = [figure(String(sig.count)), line(what)];
    if (extra) body.push(line(extra, 'ov-sub'));
    if (sig.worst) body.push(line(worstText(sig.worst), 'ov-worst'));
    return card(spec, body, false);
  }

  const paceSpec: CardSpec = { key: 'pace', title: 'Sprint pace', view: 'sprint' };
  const paceCard = card(
    paceSpec,
    [figure('…', 'ov-pending'), line('Comparing with the usual sprint…', 'ov-sub')],
    false,
  );
  paceCard.setAttribute('aria-busy', 'true');

  const fillPace = (p: SprintPace): void => {
    if (dead) return;
    const next =
      p.kind === 'verdict'
        ? card(
            paceSpec,
            [
              figure(PACE_WORD[p.status.pace], `ov-pace-${p.status.pace}`),
              line(`${p.sprint}: ${p.status.label.toLowerCase()}`),
              line(p.status.rest, 'ov-sub'),
            ],
            false,
          )
        : card(paceSpec, [line(p.sprint ? `${p.sprint}: ${p.note}` : p.note, 'ov-empty')], true);
    paceCard.replaceWith(next);
  };

  const { heldUp, late, stale, carriedOver, done } = s;
  const deps = heldUp.dependencies;
  const heldExtra =
    deps > 0
      ? `${heldUp.blocked} blocked · ${plural(deps, 'external dependency', 'external dependencies')}`
      : `${heldUp.blocked} blocked`;
  const level = ctx.profile.levels[ctx.model.cardLevel]?.name ?? 'cards';
  const pct = done.count ? Math.round((100 * done.done) / done.count) : 0;
  const doneParts = [`${done.done} of ${done.count} ${level} done`];
  if (ctx.profile.fields.points && done.points > 0) doneParts.push(`${done.donePoints} of ${done.points} points`);
  const doneSpec: CardSpec = { key: 'done', title: 'Done so far', view: 'rollup' };

  const cards = [
    paceCard,
    countCard(
      { key: 'held', title: 'Held up', view: 'blockers' },
      heldUp,
      'open items blocked or waiting on an external dependency',
      'Nothing blocked or waiting on an external dependency.',
      heldExtra,
    ),
    countCard(
      { key: 'late', title: 'Late', view: 'attention', anchor: 'att-lateTarget' },
      late,
      'open items past their target date',
      'Nothing open past its target date.',
    ),
    countCard(
      { key: 'stale', title: 'Stale', view: 'attention', anchor: 'att-stale' },
      stale,
      `in progress without a change for ${plural(DEFAULT_STALE_DAYS, 'day')} or more`,
      `Nothing in progress has gone ${plural(DEFAULT_STALE_DAYS, 'day')} without a change.`,
    ),
    countCard(
      { key: 'carried', title: 'Carried over', view: 'attention', anchor: 'att-carryOver' },
      carriedOver,
      'open items left in finished sprints',
      'Nothing left open in finished sprints.',
    ),
    done.count === 0
      ? card(doneSpec, [line(`No ${level} to count.`, 'ov-empty')], true)
      : card(doneSpec, [figure(`${pct}%`), line(doneParts.join(' · '))], false),
  ];

  container.replaceChildren(h('div', { class: 'ov' }, h('div', { class: 'ov-grid' }, ...cards)));

  // The pace card: the sprint running at the as-of time (as the Sprint view opens), from history.
  const cardsIn = (col: number): WorkItem[] => ctx.model.groups.flatMap((g) => g.cells[col] ?? []);
  const open = ctx.model.columns.map((_, i) => cardsIn(i).some((it) => !isDone(it)));
  const sprint = defaultSprint(ctx.model.columns, ctx.asOf, open);
  if (sprint === null) fillPace({ kind: 'none', sprint: null, note: 'No iterations in this project.' });
  else {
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
    ).then(fillPace);
  }

  return {
    setFilter: () => {},
    setSelected: () => {},
    destroy: () => {
      dead = true;
    },
  };
}
