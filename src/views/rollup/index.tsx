import {
  Badge,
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
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type MouseEvent,
} from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import { childrenIndex, isDone, isLate } from '../../domain/workspace';
import '../../styles/rollup.css';
import type { ContentViewProps, ViewContext } from '../contract';
import { forecastHint } from '../../domain/pace/itemForecast';
import { plural } from '../shared/format';
import { canForecast, itemForecast } from '../shared/itemForecast';
import { EmptyState, StateBadge } from '../shared/ui';
import {
  columnLookup,
  descendantsOf,
  forecast,
  summarize,
  teamsForecast,
  teamsForecastText,
  type Summary,
} from './model';

interface CardInfo {
  desc: WorkItem[];
  work: WorkItem[];
  subtree: WorkItem[];
}

type HintState = { text: string; title: string } | 'loading';

/** `set` with `key` added or removed. */
function flipped<T>(set: Set<T>, key: T): Set<T> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

/** One entry of the tree, before it is laid out (`flatten`). `kids`: a branch. */
interface Entry {
  value: string;
  kind: 'group' | 'card' | 'leaf' | 'fold' | 'line';
  item: WorkItem | null;
  title: string;
  /** Open unless toggled (groups), closed unless toggled (cards, folds). */
  openByDefault?: boolean;
  dim?: boolean;
  note?: string;
  summary?: Summary;
  kids?: () => Entry[];
  /** A line's look: the forecast sentence or the "n done" count. */
  line?: 'forecast' | 'done';
}

/** An entry in the drawn order, with its place in the tree. */
interface Node extends Entry {
  level: number;
  parent: string | undefined;
  pos: number;
  size: number;
  open: boolean;
}

function flatten(entries: Entry[], level: number, parent: string | undefined, toggled: Set<string>, out: Node[]): void {
  entries.forEach((e, i) => {
    const open = e.kids !== undefined && (e.openByDefault ?? false) !== toggled.has(e.value);
    out.push({ ...e, level, parent, pos: i + 1, size: entries.length, open });
    if (open && e.kids) flatten(e.kids(), level + 1, e.value, toggled, out);
  });
}

const NO_HINTS: ReadonlyMap<number, HintState> = new Map();

/** What every row needs from the view, the same between renders of one context. */
interface Env {
  ctx: ViewContext;
  select: (id: number) => void;
  startHint: (it: WorkItem) => void;
  sprintName: (it: WorkItem) => string;
}

function Flag({ text, kind, title }: { text: string; kind: string; title: string }) {
  return (
    <Tooltip content={title} relationship="description">
      <Badge appearance="tint" shape="rounded" size="small" className={`ru-badge ru-${kind}`}>
        {text}
      </Badge>
    </Tooltip>
  );
}

function Progress({ s }: { s: Summary }) {
  const t = s.tally;
  if (t.count === 0) return <div className="ru-prog" />;
  const pct = (n: number): string => `${(n / t.count) * 100}%`;
  return (
    <div
      className="ru-prog"
      style={{ '--done': pct(t.done), '--wip': pct(t.inProgress) } as CSSProperties}
      role="img"
      aria-label={`${t.done} of ${t.count} done, ${t.inProgress} in progress`}
    >
      <span className="ru-fill-done" />
      <span className="ru-fill-wip" />
    </div>
  );
}

function Counts({ s }: { s: Summary }) {
  const t = s.tally;
  if (t.count === 0) return <div className="ru-counts" />;
  return (
    <div className="ru-counts">
      <span>{`${t.done}/${t.count}`}</span>
      {t.points > 0 && <span className="ru-pts">{`${t.donePoints}/${t.points} pts`}</span>}
    </div>
  );
}

function Flags({ s, self, asOf }: { s: Summary; self: WorkItem | null; asOf: string }) {
  const own = self !== null && isLate(self, asOf);
  return (
    <div className="ru-flags">
      {s.blocked > 0 && <Flag text={`${s.blocked} blocked`} kind="blocked" title="Blocked items in this subtree" />}
      {s.deps > 0 && <Flag text={`${s.deps} ext dep`} kind="dep" title="Open external dependencies in this subtree" />}
      {s.late > 0 && (
        <Flag text={own ? 'late' : `${s.late} late`} kind="late" title="Target date passed and not done" />
      )}
    </div>
  );
}

/**
 * A group's forecast hint (`≈ Sprint 14 (50%)`), on demand: a button per group row, never history for
 * every group on load. The history request is the same for every item and shared (panel, Pace), so
 * the first click loads it and the next ones only compute.
 */
function Hint({ it, state, onStart }: { it: WorkItem; state: HintState | undefined; onStart: () => void }) {
  if (state === undefined)
    return (
      <span className="ru-hint" aria-live="polite">
        <Tooltip
          content="When will this be done? Loads the backlog history, once for all rows."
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

/** The columns after the name: progress, done, flags, sprints. */
function Cells({ n, env, hint }: { n: Node; env: Env; hint: HintState | undefined }) {
  const { model, asOf } = env.ctx;
  const it = n.item;
  if (n.kind === 'leaf' && it) {
    return (
      <>
        <div />
        <div className="ru-counts">{it.points !== null ? `${it.points} pts` : ''}</div>
        {n.summary && <Flags s={n.summary} self={it} asOf={asOf} />}
        <div className="ru-span">{env.sprintName(it)}</div>
      </>
    );
  }
  const s = n.summary;
  if (!s) return null;
  const a = s.first !== null ? (model.columns[s.first]?.name ?? '') : '';
  const b = s.last !== null ? (model.columns[s.last]?.name ?? '') : '';
  const forecastOf = n.kind === 'group' ? it : null;
  return (
    <>
      <Progress s={s} />
      <Counts s={s} />
      <Flags s={s} self={it} asOf={asOf} />
      <div className="ru-span">
        {s.first !== null && s.last !== null && (a === b ? a : `${a} → ${b}`)}
        {s.unplanned && <Flag text="unplanned" kind="unplanned" title="Open work with no sprint" />}
        {forecastOf && canForecast(env.ctx, forecastOf) && (
          <Hint it={forecastOf} state={hint} onStart={() => env.startHint(forecastOf)} />
        )}
      </div>
    </>
  );
}

/**
 * One tree item. On an item's row the title opens the item (and Enter does); elsewhere a click, the
 * arrow keys and the chevron fold or unfold it. Drawn again only when its node, its selection or
 * its forecast hint changes.
 */
const Row = memo(function Row({
  n,
  env,
  selected,
  hint,
}: {
  n: Node;
  env: Env;
  selected: boolean;
  hint: HintState | undefined;
}) {
  const it = n.item;
  const branch = n.kids !== undefined;
  const cls =
    `ru-row ru-${n.kind}${n.dim ? ' ru-dim' : ''}${selected ? ' ru-selected' : ''}` +
    `${n.line ? ` ru-${n.line}` : ''}`;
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
              <StateBadge item={it} profile={env.ctx.profile} />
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

/** Progress per group and card, down to the items below the cards, in a tree. */
export function RollupView({ ctx, actions, visible, selected }: ContentViewProps) {
  const { model, profile, asOf } = ctx;
  const [toggled, setToggled] = useState(() => new Set<string>());
  const [hideDone, setHideDone] = useState(true);
  /** The forecast hints asked for, with the context they were computed in: new data drops them. */
  const [hintsOf, setHints] = useState(() => ({ ctx, map: new Map<number, HintState>() }));
  const hints = hintsOf.ctx === ctx ? hintsOf.map : NO_HINTS;
  const list = useRef<HTMLDivElement>(null);

  // Per data update: the tree, each card's descendants and the summaries that do not depend on the filter.
  const { kids, infoOf, summaryOf, cardSummary, leafSummary, flat, env } = useMemo(() => {
    const kids = childrenIndex(ctx.byId.values());
    const columnOf = columnLookup(model.columns);
    const unplannedIdx = model.columns.length - 1;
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
    const summaryOf = (work: WorkItem[], subtree: WorkItem[]): Summary =>
      summarize(work, subtree, profile, asOf, columnOf, unplannedIdx);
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
          // Computed for data since replaced: not shown.
          setHints((cur) => {
            if (cur.ctx !== ctx) return cur;
            const done: HintState = 'note' in r ? { text: 'no forecast', title: r.note } : forecastHint(r);
            return { ctx, map: new Map(cur.map).set(it.id, done) };
          });
        });
      },
      sprintName: (it) => {
        const c = columnOf(it.iteration);
        return c === unplannedIdx ? 'unplanned' : (model.columns[c]?.name ?? '');
      },
    };
    return {
      kids,
      infoOf,
      summaryOf,
      flat: model.groupLevel === model.cardLevel,
      cardSummary: (card: WorkItem): Summary =>
        cached(cards, card, () => summaryOf(infoOf(card).work, infoOf(card).subtree)),
      leafSummary: (it: WorkItem): Summary => cached(leaves, it, () => summaryOf([it], [it])),
      env,
    };
  }, [ctx, model, profile, asOf, actions]);

  const forecastText = useCallback(
    (work: WorkItem[]): string | null => {
      // The whole project with its teams: each team at its own pace, on its own sprints.
      if (ctx.forecastTeams) {
        const t = teamsForecast(work, ctx.forecastTeams, asOf);
        return t && teamsForecastText(t, asOf);
      }
      const f = forecast(work, model.columns, asOf);
      if (!f) return null;
      const avg = Math.round(f.perSprint * 10) / 10;
      return `≈ ${plural(f.sprints, 'sprint')} left (${f.remaining} ${f.unit} remaining, avg ${avg} ${f.unit}/sprint)`;
    },
    [ctx.forecastTeams, model.columns, asOf],
  );

  // Per filter: each group's shown cards, summary and forecast (not again for a selection or a fold).
  const groups = useMemo(
    () =>
      model.groups.map((g) => {
        const all = g.cells.flat();
        const cards = all.filter((c) => visible(c.id));
        if (flat) return { g, all, cards, summary: null, forecast: null };
        const works = cards.flatMap((c) => infoOf(c).work);
        const subtree = cards.flatMap((c) => infoOf(c).subtree);
        const own = (item: WorkItem): WorkItem[] => {
          const desc = descendantsOf(item.id, kids);
          return desc.length > 0 ? desc : [item];
        };
        const fallback = cards.length === 0 && all.length === 0 && g.item ? own(g.item) : [];
        const summary = summaryOf(cards.length > 0 ? works : fallback, cards.length > 0 ? subtree : fallback);
        return { g, all, cards, summary, forecast: cards.length > 0 ? forecastText(works) : null };
      }),
    [model.groups, visible, flat, infoOf, kids, summaryOf, forecastText],
  );

  // The rows in drawn order: again for a filter, a fold or Hide done, not for a selection.
  const nodes = useMemo(() => {
    const leaf = (it: WorkItem, card: WorkItem): Entry => ({
      value: `l:${card.id}:${it.id}`,
      kind: 'leaf',
      item: it,
      title: it.title,
      summary: leafSummary(it),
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
        summary: cardSummary(c),
        kids:
          info.desc.length > 0
            ? () => [
                ...openKids.map((d) => leaf(d, c)),
                ...(done > 0
                  ? [
                      {
                        value: `d:${c.id}`,
                        kind: 'line' as const,
                        line: 'done' as const,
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
      const isFullyDone = (c: WorkItem): boolean => isDone(c) && infoOf(c).work.every(isDone);
      const doneCards = hideDone ? cards.filter(isFullyDone) : [];
      const shown = hideDone ? cards.filter((c) => !isFullyDone(c)) : cards;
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
    let shownCards = 0;
    let allCards = 0;
    for (const { g, all, cards, summary, forecast: text } of groups) {
      allCards += all.length;
      shownCards += cards.length;
      if (flat || !summary) {
        top.push(...cardsWithFold(cards, 'flat'));
        continue;
      }
      const key = g.item ? `g${g.item.id}` : 'g-null';
      const empty = cards.length === 0;
      top.push({
        value: key,
        kind: 'group',
        item: g.item,
        title: 'Ungrouped',
        summary,
        openByDefault: true,
        dim: empty,
        note: empty ? (all.length === 0 ? '(no cards)' : '(no matching cards)') : undefined,
        kids: empty
          ? undefined
          : () => [
              ...(text
                ? [{ value: `fc:${key}`, kind: 'line' as const, line: 'forecast' as const, item: null, title: text }]
                : []),
              ...cardsWithFold(cards, key),
            ],
      });
    }
    const out: Node[] = [];
    flatten(top, 1, undefined, toggled, out);
    return { out, shownCards, allCards };
  }, [groups, flat, hideDone, toggled, infoOf, cardSummary, leafSummary]);

  const openItems = useMemo(() => nodes.out.filter((n) => n.open).map((n) => n.value), [nodes]);
  const onOpenChange: FlatTreeProps['onOpenChange'] = (_, data) => setToggled((s) => flipped(s, String(data.value)));

  // On `selected`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (selected.id === null) return;
    list.current?.querySelector<HTMLElement>('.ru-selected')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [selected]);

  return (
    <div className="ru-root">
      <div className="ru-bar">
        <Checkbox label="Hide done" checked={hideDone} onChange={(_, d) => setHideDone(d.checked === true)} />
        <span className="ru-count-all">{`${nodes.shownCards} of ${nodes.allCards} cards`}</span>
      </div>
      <div className="ru-head" aria-hidden="true">
        <div>Item</div>
        <div className="ru-cells">
          <div>Progress</div>
          <div>Done</div>
          <div>Flags</div>
          <div>Sprints</div>
        </div>
      </div>
      <div className="ru-list" ref={list}>
        {nodes.out.length === 0 ? (
          <EmptyState text="No items to show." />
        ) : (
          <FlatTree aria-label="Rollup" openItems={openItems as TreeItemValue[]} onOpenChange={onOpenChange}>
            {nodes.out.map((n) => (
              <Row
                key={n.value}
                n={n}
                env={env}
                selected={n.item !== null && n.item.id === selected.id}
                hint={n.kind === 'group' && n.item ? hints.get(n.item.id) : undefined}
              />
            ))}
          </FlatTree>
        )}
      </div>
    </div>
  );
}
