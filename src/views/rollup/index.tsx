import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Button,
  Checkbox,
  FlatTree,
  FlatTreeItem,
  Tooltip,
  TreeItemLayout,
  type FlatTreeProps,
  type TreeItemValue,
} from '@fluentui/react-components';
import {
  memo,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import { flushSync } from 'react-dom';
import type { WorkItem } from '../../api/generated/WorkItem';
import { formatNumber } from '../../domain/pace/stats';
import { lateCheck } from '../../domain/due';
import { waitingNow } from '../../domain/linkItems';
import { childrenIndex, isDone, isHeldBack } from '../../domain/workspace';
import '../../styles/rollup.css';
import { countedLevelText } from '../../domain/pace/points';
import { cardWorkFinder, countedGroups, countedOf, itemShare } from '../../domain/pace/progress';
import type { ContentViewProps, ViewContext } from '../contract';
import { forecastHint } from '../../domain/pace/itemForecast';
import { AVERAGE_METHOD_LABEL, SIMULATION_METHOD_LABEL } from '../../domain/pace/forecast';
import { plural } from '../shared/format';
import { canForecast, itemForecast } from '../shared/itemForecast';
import { keptRows, useRowWindow } from '../shared/rowWindow';
import { EmptyState, StateBadge } from '../shared/ui';
import {
  columnLookup,
  columnRanks,
  descendantsOf,
  exactPoints,
  doneText,
  estimateOf,
  groupRow,
  numberWidth,
  pointsText,
  rowAfterKey,
  shareText,
  summarize,
  type Estimate,
  type Summary,
} from './model';

interface CardInfo {
  desc: WorkItem[];
  work: WorkItem[];
  subtree: WorkItem[];
}

type HintState = { text: string; title: string } | 'loading';

function flipped<T>(set: Set<T>, key: T): Set<T> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

interface Entry {
  value: string;
  kind: 'group' | 'card' | 'leaf' | 'fold' | 'line';
  item: WorkItem | null;
  title: string;
  openByDefault?: boolean;
  dim?: boolean;
  note?: string;
  summary?: () => Summary;
  kids?: () => Entry[];
  estimate?: Estimate | null;
}

interface Node extends Entry {
  level: number;
  parent: string | undefined;
  pos: number;
  size: number;
  open: boolean;
}

// Until measured, allow for a single-line row and Fluent's 2 px gap.
const ROW_PX = 35;
const VALUE = 'data-fui-tree-item-value';

function flatten(entries: Entry[], level: number, parent: string | undefined, toggled: Set<string>, out: Node[]): void {
  entries.forEach((e, i) => {
    const open = e.kids !== undefined && (e.openByDefault ?? false) !== toggled.has(e.value);
    out.push({ ...e, level, parent, pos: i + 1, size: entries.length, open });
    if (open && e.kids) flatten(e.kids(), level + 1, e.value, toggled, out);
  });
}

const NO_HINTS: ReadonlyMap<number, HintState> = new Map();

interface Env {
  ctx: ViewContext;
  select: (id: number) => void;
  startHint: (it: WorkItem) => void;
}

function Flag({ text, title, className = '' }: { text: string; title: string; className?: string }) {
  return (
    <Tooltip content={title} relationship="description">
      <span className={`ru-flag ${className}`}>{text}</span>
    </Tooltip>
  );
}

const Unplanned = ({ className }: { className?: string }) => (
  <Flag text="unplanned" title="Open work with no sprint" className={className} />
);

function Progress({ s }: { s: Summary }) {
  const { total, done, inProgress, blocked } = s.share;
  if (total === 0) return <div />;
  const pct = (n: number): string => `${(n / total) * 100}%`;
  return (
    <div
      className="ru-prog"
      style={{ '--done': pct(done), '--wip': pct(inProgress), '--blocked-part': pct(blocked) } as CSSProperties}
      role="img"
      aria-label={shareText(s.share)}
    >
      <span className="ru-fill-done" />
      <span className="ru-fill-wip" />
      <span className="ru-fill-blocked" />
    </div>
  );
}

function Points({ s }: { s: Summary }) {
  const text = pointsText(s.tally);
  const exact = exactPoints(s.tally);
  if (!text) return <div className="ru-points" />;
  return (
    <div className="ru-num ru-points">
      {exact ? (
        <Tooltip content={exact} relationship="description">
          <span>{text}</span>
        </Tooltip>
      ) : (
        text
      )}
      <span className="sr-only"> points</span>
    </div>
  );
}

function Flags({ s, group = false }: { s: Summary; group?: boolean }) {
  const apart = !s.selfCounted;
  // After a word about the row itself, a bare number would read as being about the row too.
  const below = (own: boolean): string => (own ? ' below' : '');
  const lateBelow = group || !s.ownLate ? s.lateBelow : 0;
  return (
    <div className="ru-flags">
      {apart && s.ownBlocked && <Flag text="blocked" title="This item is blocked" />}
      {s.blocked > 0 && (
        <Flag
          text={`${s.blocked} blocked${below(apart && s.ownBlocked)}`}
          title={apart ? 'Blocked items below' : 'Blocked items here or below'}
        />
      )}
      {apart && s.ownDep && <Flag text="external" title="This item is an open external dependency" />}
      {s.deps > 0 && (
        <Flag
          text={`${s.deps} external${below(apart && s.ownDep)}`}
          title={apart ? 'Open external dependencies below' : 'Open external dependencies here or below'}
        />
      )}
      {s.ownLate && (
        <Flag text="late" title="This item is late: past target date, or no target date and sprint ended" />
      )}
      {lateBelow > 0 && (
        <Flag
          text={`${lateBelow} late${below(s.ownLate)}`}
          title="Late items below: past target date, or no target date and sprint ended"
        />
      )}
      {/* A warning, so it moves here when a narrow window drops the Sprints column. */}
      {s.unplanned && <Unplanned className="ru-no-sprints" />}
    </div>
  );
}

// Forecasts load on demand rather than on view load; the history request is shared across items and views so later clicks only compute.
function Hint({ it, state, onStart }: { it: WorkItem; state: HintState | undefined; onStart: () => void }) {
  if (state === undefined)
    return (
      <span className="ru-hint" aria-live="polite">
        <Tooltip
          content={`Run a ${SIMULATION_METHOD_LABEL} over past sprints for a 50% likely finish date. Loads backlog history once for all rows.`}
          relationship="description"
        >
          <Button
            appearance="transparent"
            size="small"
            className="ru-hint-btn"
            aria-label={`Forecast ${it.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onStart();
            }}
            onKeyDown={(e) => e.stopPropagation()}
          >
            Forecast
          </Button>
        </Tooltip>
      </span>
    );
  if (state === 'loading')
    return (
      <span className="ru-hint" aria-live="polite">
        Forecasting…
      </span>
    );
  return (
    <Tooltip content={state.title} relationship="description">
      <span className="ru-hint" aria-live="polite">
        {state.text}
      </span>
    </Tooltip>
  );
}

function Finish({ n, env, hint }: { n: Node; env: Env; hint: HintState | undefined }) {
  const { item, estimate } = n;
  return (
    <div className="ru-finish">
      {estimate && (
        <Tooltip content={estimate.detail} relationship="description">
          <span>
            <span className="sr-only">Finish </span>
            {estimate.short}
          </span>
        </Tooltip>
      )}
      {item && canForecast(env.ctx, item) && <Hint it={item} state={hint} onStart={() => env.startHint(item)} />}
      {estimate?.cautions.map((text) => (
        <span key={text} className="ru-caution">
          {text}
        </span>
      ))}
    </div>
  );
}

function Cells({ n, env, hint }: { n: Node; env: Env; hint: HintState | undefined }) {
  const { model, profile } = env.ctx;
  const it = n.item;
  if (!n.summary) return null;
  const s = n.summary();
  const leaf = n.kind === 'leaf';
  const a = s.first !== null ? (model.columns[s.first]?.name ?? '') : '';
  const b = s.last !== null ? (model.columns[s.last]?.name ?? '') : '';
  return (
    <>
      <div className="ru-state">{it && <StateBadge item={it} profile={profile} />}</div>
      {leaf ? <div /> : <Progress s={s} />}
      <div className="ru-num">{!leaf && s.tally.count > 0 && doneText(s.tally)}</div>
      {!leaf ? (
        <Points s={s} />
      ) : (
        <div className="ru-num ru-points">
          {s.tally.points > 0 && (
            <>
              {formatNumber(s.tally.points)}
              <span className="sr-only"> points</span>
            </>
          )}
        </div>
      )}
      <Flags s={s} group={n.kind === 'group'} />
      <div className="ru-span">
        {s.first !== null && s.last !== null && (
          <span>
            <span className="ru-sprint">{a}</span>
            {a !== b && (
              <>
                {' to '}
                <span className="ru-sprint">{b}</span>
              </>
            )}
          </span>
        )}
        {s.unplanned && <Unplanned />}
      </div>
      {n.kind === 'group' && <Finish n={n} env={env} hint={hint} />}
    </>
  );
}

function HowCounted({ ctx, estimates }: { ctx: ViewContext; estimates: { title: string; detail: string }[] | null }) {
  const level = ctx.units?.level ?? null;
  return (
    <Accordion className="ru-how" collapsible>
      <AccordionItem value="how">
        <AccordionHeader size="small" button={{ 'aria-label': 'How this is counted: Rollup' }}>
          How this is counted
        </AccordionHeader>
        <AccordionPanel className="ru-how-body">
          <ul>
            <li>
              <b>Items</b>: Done and total items under a card, or the card itself if it has none. A group totals its
              matching cards. Removed items are excluded.
            </li>
            <li>
              <b>Progress</b>: Green is done, blue is in progress, red is blocked or waiting on an open dependency. Each
              item is in one part: done, then blocked or waiting (even if unstarted), then in progress. Uses points from
              the counted level below the row, or items when none has points. The row's own points do not count.
            </li>
            <li>
              <b>Points</b>:{' '}
              {level === null
                ? 'No counted item has points.'
                : `Done and total points. ${countedLevelText(ctx.profile, level)}. Points on other levels are excluded. A group totals its matching cards and any counted items directly under it.`}
            </li>
            <li>
              <b>Needs a look</b>: Open items that are blocked, external dependencies, or late (past target date, or no
              target date after the sprint ended).
            </li>
            <li>
              <b>Sprints</b>: First to last sprint of open work. Unplanned means open work with no sprint.
            </li>
            {estimates && (
              <li>
                <b>Finish</b>: Simple average divides open work by the average finished per past sprint. Forecast runs a{' '}
                {SIMULATION_METHOD_LABEL} instead and loads backlog history once for all rows.
                <ul>
                  {estimates.map((e, i) => (
                    <li key={i}>
                      <b>{e.title}</b>: {e.detail}
                    </li>
                  ))}
                </ul>
              </li>
            )}
          </ul>
        </AccordionPanel>
      </AccordionItem>
    </Accordion>
  );
}

const Row = memo(function Row({
  n,
  gap,
  env,
  selected,
  hint,
}: {
  n: Node;
  gap: number;
  env: Env;
  selected: boolean;
  hint: HintState | undefined;
}) {
  const it = n.item;
  const branch = n.kids !== undefined;
  const cls = `ru-row ru-${n.kind}${n.dim ? ' ru-dim' : ''}${selected ? ' ru-selected' : ''}`;
  const onClick = (e: MouseEvent<HTMLDivElement>): void => {
    if (!it) return;
    if (branch && !(e.target instanceof Element && e.target.closest('.ru-title'))) return;
    e.preventDefault();
    env.select(it.id);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!it || e.key !== 'Enter' || e.target !== e.currentTarget) return;
    e.preventDefault();
    env.select(it.id);
  };
  return (
    <FlatTreeItem
      value={n.value}
      parentValue={n.parent}
      aria-level={n.level}
      aria-setsize={n.size}
      aria-posinset={n.pos}
      itemType={branch ? 'branch' : 'leaf'}
      className={cls}
      style={gap > 0 ? { marginTop: gap } : undefined}
      data-id={it ? String(it.id) : undefined}
      aria-current={selected ? 'true' : undefined}
      onClick={onClick}
      onKeyDown={onKeyDown}
    >
      <TreeItemLayout
        className="ru-layout"
        main={{ className: 'ru-main' }}
        aside={{ className: 'ru-cells', children: <Cells n={n} env={env} hint={hint} /> }}
      >
        <span className="ru-name">
          {it ? (
            <>
              <span className="ru-title" title={it.title}>
                {it.title}
              </span>
              <span className="ru-id">{`#${it.id}`}</span>
            </>
          ) : (
            <span className="ru-title-plain">{n.title}</span>
          )}
          {n.note && <span className="ru-note">{n.note}</span>}
        </span>
      </TreeItemLayout>
    </FlatTreeItem>
  );
});

export function RollupView({ ctx, actions, visible, selected }: ContentViewProps) {
  const { model, profile, asOf } = ctx;
  const [toggled, setToggled] = useState(() => new Set<string>());
  const [hideDone, setHideDone] = useState(true);
  // Paired with ctx so new data drops stale hints without an effect.
  const [hintsOf, setHints] = useState(() => ({ ctx, map: new Map<number, HintState>() }));
  const hints = hintsOf.ctx === ctx ? hintsOf.map : NO_HINTS;
  const list = useRef<HTMLDivElement>(null);

  const { kids, infoOf, cardWork, ownSummary, cardSummary, leafSummary, flat, env } = useMemo(() => {
    const kids = childrenIndex(ctx.byId.values());
    const isLate = lateCheck(ctx.sprints, asOf);
    const columnOf = columnLookup(model.columns);
    const ranks = columnRanks(model.columns);
    const cardWork = cardWorkFinder(model, ctx.byId.values());
    const waiting = waitingNow(ctx.openItemLinks, profile);
    const isHeld = (it: WorkItem): boolean => isHeldBack(it, waiting, profile);
    const infos = new Map<number, CardInfo>();
    const infoOf = (card: WorkItem): CardInfo => {
      let i = infos.get(card.id);
      if (!i) {
        const desc = descendantsOf(card.id, kids);
        i = { desc, work: desc.length > 0 ? desc : [card], subtree: [card, ...desc] };
        infos.set(card.id, i);
      }
      return i;
    };
    const summaryOf = (
      work: WorkItem[],
      subtree: WorkItem[],
      self: WorkItem | null,
      counted = countedOf(profile, ctx.units, subtree),
    ): Summary => summarize(work, subtree, profile, isLate, columnOf, ranks, self, counted, isHeld);
    // With one team chosen, parents of other teams keep their row but count in no total.
    const ownSummary: typeof summaryOf = (work, subtree, self, counted) =>
      summaryOf(work.filter(ctx.isOwn), subtree.filter(ctx.isOwn), self, counted?.filter(ctx.isOwn));
    const cached = (cache: Map<number, Summary>, it: WorkItem, make: () => Summary): Summary => {
      let v = cache.get(it.id);
      if (!v) {
        v = make();
        cache.set(it.id, v);
      }
      return v;
    };
    const cards = new Map<number, Summary>();
    const leaves = new Map<number, Summary>();
    const env: Env = {
      ctx,
      select: (id) => actions.select(id),
      startHint: (it) => {
        const put = (h: HintState): void =>
          setHints((cur) => ({ ctx, map: new Map(cur.ctx === ctx ? cur.map : []).set(it.id, h) }));
        put('loading');
        void itemForecast(ctx, actions, it).then((r) => {
          setHints((cur) => {
            if (cur.ctx !== ctx) return cur;
            const done: HintState = 'note' in r ? { text: 'no forecast', title: r.note } : forecastHint(r);
            return { ctx, map: new Map(cur.map).set(it.id, done) };
          });
        });
      },
    };
    return {
      kids,
      infoOf,
      cardWork,
      ownSummary,
      flat: model.groupLevel === model.cardLevel,
      cardSummary: (card: WorkItem): Summary =>
        cached(cards, card, () => {
          const { work, subtree, desc } = infoOf(card);
          return { ...ownSummary(work, subtree, card), share: itemShare(card, desc, { ...ctx, isHeld }) };
        }),
      leafSummary: (it: WorkItem): Summary =>
        cached(leaves, it, () => summaryOf([it], [it], it, countedOf(profile, ctx.units, [it]).filter(ctx.isOwn))),
      env,
    };
  }, [ctx, model, profile, asOf, actions]);

  const { units } = ctx;
  const counted = useMemo(
    () => countedGroups({ model, profile, visible, units }, ctx.byId.values()),
    [model, profile, visible, units, ctx.byId],
  );
  const groups = useMemo(
    () =>
      model.groups.map((g, i) => {
        const all = g.cells.flat();
        const cards = all.filter((c) => visible(c.id));
        if (flat) return { g, all, cards, summary: null, estimate: null };
        const own = cards.map(cardWork);
        const works = own.flatMap((w) => w.work);
        const subtree = own.flatMap((w) => w.subtree);
        const ownOf = (item: WorkItem): WorkItem[] => {
          const desc = descendantsOf(item.id, kids);
          return desc.length > 0 ? desc : [item];
        };
        const fallback = cards.length === 0 && all.length === 0 && g.item ? ownOf(g.item) : [];
        const summary = ownSummary(
          cards.length > 0 ? works : fallback,
          cards.length > 0 ? subtree : fallback,
          g.item,
          counted?.[i],
        );
        const items = (counted?.[i] ?? works).filter(ctx.isOwn);
        const estimate = cards.length > 0 ? estimateOf(items, model.columns, asOf, ctx.forecastTeams, units) : null;
        return { g, all, cards, summary, estimate };
      }),
    [model, visible, flat, cardWork, kids, ownSummary, counted, asOf, units, ctx.forecastTeams, ctx.isOwn],
  );

  const { folded, shownCards, allCards } = useMemo(() => {
    const isCounted = (c: WorkItem): boolean => c.state_category !== 'removed' && ctx.isOwn(c);
    const cards = groups.flatMap((g) => g.cards);
    const folded = new Set(hideDone ? cards.filter((c) => isDone(c) && infoOf(c).work.every(isDone)) : []);
    return {
      folded,
      shownCards: cards.filter((c) => isCounted(c) && !folded.has(c)).length,
      allCards: groups.reduce((n, g) => n + g.all.filter(isCounted).length, 0),
    };
  }, [groups, hideDone, infoOf, ctx]);

  const nodes = useMemo(() => {
    const leaf = (it: WorkItem, card: WorkItem): Entry => ({
      value: `l:${card.id}:${it.id}`,
      kind: 'leaf',
      item: it,
      title: it.title,
      summary: () => leafSummary(it),
    });
    const card = (c: WorkItem): Entry => {
      const info = infoOf(c);
      const openKids = info.desc.filter((d) => !isDone(d));
      const done = info.desc.length - openKids.length;
      return {
        value: `c:${c.id}`,
        kind: 'card',
        item: c,
        title: c.title,
        summary: () => cardSummary(c),
        kids:
          info.desc.length > 0
            ? () => [
                ...openKids.map((d) => leaf(d, c)),
                ...(done > 0
                  ? [
                      {
                        value: `d:${c.id}`,
                        kind: 'line' as const,
                        item: null,
                        title: `${done} done`,
                      },
                    ]
                  : []),
              ]
            : undefined,
      };
    };
    const cardsWithFold = (cards: WorkItem[], key: string): Entry[] => {
      const doneCards = cards.filter((c) => folded.has(c));
      const shown = cards.filter((c) => !folded.has(c));
      const out = shown.map(card);
      if (doneCards.length > 0)
        out.push({
          value: `f:${key}:done`,
          kind: 'fold',
          item: null,
          title: plural(doneCards.length, 'done card'),
          kids: () => doneCards.map(card),
        });
      return out;
    };
    const top: Entry[] = [];
    for (const { g, all, cards, summary, estimate } of groups) {
      if (flat || !summary) {
        top.push(...cardsWithFold(cards, 'flat'));
        continue;
      }
      const row = groupRow(g.item);
      const key = row.value;
      const empty = cards.length === 0;
      top.push({
        ...row,
        kind: 'group',
        item: g.item,
        summary: () => summary,
        openByDefault: true,
        dim: empty,
        note: empty ? (all.length === 0 ? '(no cards)' : '(no matching cards)') : undefined,
        estimate,
        kids: empty ? undefined : () => cardsWithFold(cards, key),
      });
    }
    const out: Node[] = [];
    flatten(top, 1, undefined, toggled, out);
    return out;
  }, [groups, flat, folded, toggled, infoOf, cardSummary, leafSummary]);

  const openItems = useMemo(() => nodes.filter((n) => n.open).map((n) => n.value), [nodes]);
  const onOpenChange: FlatTreeProps['onOpenChange'] = (_, data) => setToggled((s) => flipped(s, String(data.value)));

  const widths = useMemo(() => {
    const tallies = groups.flatMap((g) => [
      ...(g.summary ? [g.summary.tally] : []),
      ...g.cards.map((c) => cardSummary(c).tally),
    ]);
    return {
      '--ru-items': `${numberWidth(tallies.map(doneText))}rem`,
      '--ru-points': `${numberWidth(tallies.map(pointsText))}rem`,
    } as CSSProperties;
  }, [groups, cardSummary]);
  const estimates = useMemo(
    () =>
      groups.flatMap(({ g, estimate }) =>
        estimate ? [{ title: groupRow(g.item).title, detail: estimate.detail }] : [],
      ),
    [groups],
  );

  const [focused, setFocused] = useState<string | null>(null);
  const [tabbable, setTabbable] = useState<string | null>(null);
  const keys = useMemo(() => nodes.map((n) => n.value), [nodes]);
  // Keep both the focused row and the tree's tab stop mounted; Forecast focus can put them on different rows.
  const kept = useMemo(() => {
    const at = (key: string | null): number => Math.max(0, key === null ? 0 : keys.indexOf(key));
    const hasButton = (i: number): boolean => {
      const n = nodes[i];
      return n?.kind === 'group' && n.item !== null && !hints.has(n.item.id) && canForecast(ctx, n.item);
    };
    return keptRows(keys.length, hasButton, at(focused), at(tabbable));
  }, [ctx, nodes, hints, keys, focused, tabbable]);
  const { rows, after, show, pin } = useRowWindow(list, VALUE, keys, ROW_PX, kept);

  const onFocus = (e: FocusEvent<HTMLDivElement>): void => {
    const row = e.target.closest('[role="treeitem"]');
    const value = row?.getAttribute(VALUE);
    if (!value) return;
    setFocused(value);
    if (row === e.target) setTabbable(value);
    pin(value);
  };
  // Mount the target row synchronously so it exists before focus moves to it.
  const onNavigation: FlatTreeProps['onNavigation'] = (event, data) => {
    if (data.type === 'Click') return;
    event.preventDefault();
    const to = keys[rowAfterKey(nodes, keys.indexOf(String(data.value)), data.type, data.event.key)];
    if (to === undefined) return;
    flushSync(() => setFocused(to));
    list.current?.querySelector<HTMLElement>(`[${VALUE}="${CSS.escape(to)}"]`)?.focus();
  };

  // On `selected`, not its id: selecting the same item again scrolls to it again.
  const reveal = useEffectEvent((id: number) => {
    const row = nodes.find((n) => n.item?.id === id);
    if (row) show(row.value);
  });
  useEffect(() => {
    if (selected.id !== null) reveal(selected.id);
  }, [selected]);

  return (
    <div className={`ru-root${flat ? ' ru-flat' : ''}`} style={widths}>
      <div className="ru-bar">
        <Checkbox label="Show done" checked={!hideDone} onChange={(_, d) => setHideDone(d.checked !== true)} />
        <span className="ru-count-all">{`${shownCards} of ${allCards} cards`}</span>
        {estimates.length > 0 && (
          <span className="ru-method">{`Finish: ${AVERAGE_METHOD_LABEL}, if groups keep their share of time`}</span>
        )}
        <HowCounted ctx={ctx} estimates={flat ? null : estimates} />
      </div>
      <div className="ru-head" aria-hidden="true">
        <div>Item</div>
        <div className="ru-cells">
          <div className="ru-state">State</div>
          <div>Progress</div>
          <div className="ru-num">Items</div>
          <div className="ru-num ru-points">Points</div>
          <div>Needs a look</div>
          <div className="ru-span">Sprints</div>
          {!flat && <div>Finish</div>}
        </div>
      </div>
      <div className="ru-list" ref={list}>
        {nodes.length === 0 ? (
          <EmptyState text="No items to show." />
        ) : (
          <FlatTree
            aria-label="Rollup"
            openItems={openItems as TreeItemValue[]}
            onOpenChange={onOpenChange}
            onNavigation={onNavigation}
            onFocus={onFocus}
            style={{ paddingBottom: after }}
          >
            {rows.map(({ index, gap }) => {
              const n = nodes[index];
              return (
                n && (
                  <Row
                    key={n.value}
                    n={n}
                    gap={gap}
                    env={env}
                    selected={n.item !== null && n.item.id === selected.id}
                    hint={n.kind === 'group' && n.item ? hints.get(n.item.id) : undefined}
                  />
                )
              );
            })}
          </FlatTree>
        )}
      </div>
    </div>
  );
}
