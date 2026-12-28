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
import { pointsAmount } from '../../domain/pace/stats';
import { lateCheck } from '../../domain/due';
import { childrenIndex, isDone } from '../../domain/workspace';
import '../../styles/rollup.css';
import { otherLevelText } from '../../domain/pace/points';
import type { ContentViewProps, ViewContext } from '../contract';
import { forecastHint } from '../../domain/pace/itemForecast';
import { AVERAGE_METHOD_LABEL, SIMULATION_METHOD_LABEL } from '../../domain/pace/forecast';
import { plural } from '../shared/format';
import { canForecast, itemForecast } from '../shared/itemForecast';
import { keptRows, useRowWindow } from '../shared/rowWindow';
import { EmptyState, StateBadge } from '../shared/ui';
import {
  cardWorkFinder,
  columnLookup,
  columnRanks,
  descendantsOf,
  estimateAmount,
  estimateWhy,
  exactPoints,
  leftOutPart,
  countedGroups,
  countedOf,
  doneText,
  doneWidth,
  forecast,
  groupRow,
  pointsText,
  rowAfterKey,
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
  line?: 'forecast' | 'done';
  why?: string;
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

const NO_ESTIMATE = `No estimate (${AVERAGE_METHOD_LABEL})`;
const NO_HINTS: ReadonlyMap<number, HintState> = new Map();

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
  const exact = exactPoints(t);
  return (
    <div className="ru-counts">
      <span>{doneText(t)}</span>
      {exact ? (
        <Tooltip content={exact} relationship="description">
          <span className="ru-pts">{pointsText(t)}</span>
        </Tooltip>
      ) : (
        t.points > 0 && <span className="ru-pts">{pointsText(t)}</span>
      )}
    </div>
  );
}

function Flags({ s, group = false }: { s: Summary; group?: boolean }) {
  const apart = !s.selfCounted;
  return (
    <div className="ru-flags">
      {apart && s.ownBlocked && <Flag text="blocked" kind="blocked" title="This item is blocked" />}
      {s.blocked > 0 && (
        <Flag
          text={`${s.blocked} blocked`}
          kind="blocked"
          title={apart ? 'Blocked items below' : 'Blocked items here or below'}
        />
      )}
      {apart && s.ownDep && <Flag text="ext dep" kind="dep" title="This item is an open external dependency" />}
      {s.deps > 0 && (
        <Flag
          text={`${s.deps} ext dep`}
          kind="dep"
          title={apart ? 'Open external dependencies below' : 'Open external dependencies here or below'}
        />
      )}
      {s.ownLate && (
        <Flag text="late" kind="late" title="This item is late: past target date, or no target date and sprint ended" />
      )}
      {s.lateBelow > 0 && (group || !s.ownLate) && (
        <Flag
          text={`${s.lateBelow} late`}
          kind="late"
          title="Late items below: past target date, or no target date and sprint ended"
        />
      )}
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

function Cells({ n, env, hint }: { n: Node; env: Env; hint: HintState | undefined }) {
  const { model } = env.ctx;
  const it = n.item;
  if (n.kind === 'leaf' && it) {
    return (
      <>
        <div />
        <div className="ru-counts">{it.points !== null ? pointsAmount(it.points) : ''}</div>
        {n.summary && <Flags s={n.summary()} />}
        <div className="ru-span">{env.sprintName(it)}</div>
      </>
    );
  }
  if (!n.summary) return null;
  const s = n.summary();
  const a = s.first !== null ? (model.columns[s.first]?.name ?? '') : '';
  const b = s.last !== null ? (model.columns[s.last]?.name ?? '') : '';
  const forecastOf = n.kind === 'group' ? it : null;
  return (
    <>
      <Progress s={s} />
      <Counts s={s} />
      <Flags s={s} group={n.kind === 'group'} />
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
              <StateBadge item={it} profile={env.ctx.profile} />
            </>
          ) : (
            <span className="ru-title-plain" title={n.why}>
              {n.title}
            </span>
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
    const unplannedIdx = model.columns.length - 1;
    const ranks = columnRanks(model.columns);
    const cardWork = cardWorkFinder(model, ctx.byId.values());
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
    ): Summary => summarize(work, subtree, profile, isLate, columnOf, ranks, self, counted);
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
      sprintName: (it) => {
        const c = columnOf(it.iteration);
        return c === unplannedIdx ? 'unplanned' : (model.columns[c]?.name ?? '');
      },
    };
    return {
      kids,
      infoOf,
      cardWork,
      ownSummary,
      flat: model.groupLevel === model.cardLevel,
      cardSummary: (card: WorkItem): Summary =>
        cached(cards, card, () => ownSummary(infoOf(card).work, infoOf(card).subtree, card)),
      leafSummary: (it: WorkItem): Summary => cached(leaves, it, () => summaryOf([it], [it], it)),
      env,
    };
  }, [ctx, model, profile, asOf, actions]);

  const { units } = ctx;
  const counted = useMemo(
    () => countedGroups({ model, profile, visible, units }, ctx.byId.values()),
    [model, profile, visible, units, ctx.byId],
  );
  const forecastText = useCallback(
    (work: WorkItem[]): { text: string; why?: string } | null => {
      const level = otherLevelText({ units, model, profile });
      if (ctx.forecastTeams) {
        const t = teamsForecast(work, ctx.forecastTeams, asOf, units);
        if (t && 'none' in t) return { text: NO_ESTIMATE, why: t.none };
        return t && { text: teamsForecastText(t, asOf), why: units && estimateWhy(units, t, level) };
      }
      const f = forecast(work, model.columns, asOf, units);
      if (!f) return null;
      if ('none' in f) return { text: NO_ESTIMATE, why: f.none };
      return {
        text:
          `≈ ${plural(f.sprints, 'sprint')} left ` +
          `(${AVERAGE_METHOD_LABEL}: ${estimateAmount(f.remaining, f.unit)} remaining, avg ${estimateAmount(f.perSprint, f.unit)}/sprint${leftOutPart(f.leftOut)})`,
        why: units && estimateWhy(units, f, level),
      };
    },
    [ctx.forecastTeams, units, model, profile, asOf],
  );

  const groups = useMemo(
    () =>
      model.groups.map((g, i) => {
        const all = g.cells.flat();
        const cards = all.filter((c) => visible(c.id));
        if (flat) return { g, all, cards, summary: null, forecast: null };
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
        return { g, all, cards, summary, forecast: cards.length > 0 ? forecastText(items) : null };
      }),
    [model.groups, visible, flat, cardWork, kids, ownSummary, counted, forecastText, ctx.isOwn],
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
    for (const { g, all, cards, summary, forecast: text } of groups) {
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
        kids: empty
          ? undefined
          : () => [
              ...(text
                ? [
                    {
                      value: `fc:${key}`,
                      kind: 'line' as const,
                      line: 'forecast' as const,
                      item: null,
                      title: text.text,
                      why: text.why,
                    },
                  ]
                : []),
              ...cardsWithFold(cards, key),
            ],
      });
    }
    const out: Node[] = [];
    flatten(top, 1, undefined, toggled, out);
    return out;
  }, [groups, flat, folded, toggled, infoOf, cardSummary, leafSummary]);

  const openItems = useMemo(() => nodes.filter((n) => n.open).map((n) => n.value), [nodes]);
  const onOpenChange: FlatTreeProps['onOpenChange'] = (_, data) => setToggled((s) => flipped(s, String(data.value)));

  const doneRem = useMemo(
    () => doneWidth(groups.flatMap((g) => (g.summary ? [g.summary.tally] : g.cards.map((c) => cardSummary(c).tally)))),
    [groups, cardSummary],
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
    <div className="ru-root" style={{ '--ru-done': `${doneRem}rem` } as CSSProperties}>
      <div className="ru-bar">
        <Checkbox label="Show done" checked={!hideDone} onChange={(_, d) => setHideDone(d.checked !== true)} />
        <span className="ru-count-all">{`${shownCards} of ${allCards} cards`}</span>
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
