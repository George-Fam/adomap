import type { ComponentChildren, VNode } from 'preact';
import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { WorkItem } from '../../api/generated/WorkItem';
import { childrenIndex, isDone, isLate } from '../../domain/workspace';
import '../../styles/rollup.css';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { forecastHint } from '../../domain/pace/itemForecast';
import { plural } from '../shared/format';
import { canForecast, itemForecast } from '../shared/itemForecast';
import { mountContent, StateChip, useViewHandle, type ViewHandle } from '../shared/preact';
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

interface Props {
  ctx: ViewContext;
  actions: ViewActions;
  handle: ViewHandle;
}

/** `set` with `key` added or removed. */
function flipped<T>(set: Set<T>, key: T): Set<T> {
  const next = new Set(set);
  if (!next.delete(key)) next.add(key);
  return next;
}

function Badge({ text, kind, title }: { text: string; kind: string; title: string }) {
  return (
    <span class={`chip ru-badge ru-${kind}`} title={title}>
      {text}
    </span>
  );
}

function Progress({ s }: { s: Summary }) {
  const t = s.tally;
  if (t.count === 0) return <div class="ru-prog" />;
  const pct = (n: number): string => `${(n / t.count) * 100}%`;
  return (
    <div
      class="ru-prog"
      style={{ '--done': pct(t.done), '--wip': pct(t.inProgress) }}
      role="img"
      aria-label={`${t.done} of ${t.count} done, ${t.inProgress} in progress`}
    >
      <span class="ru-fill-done" />
      <span class="ru-fill-wip" />
    </div>
  );
}

function Counts({ s }: { s: Summary }) {
  const t = s.tally;
  if (t.count === 0) return <div class="ru-counts" />;
  return (
    <div class="ru-counts">
      <span>{`${t.done}/${t.count}`}</span>
      {t.points > 0 && <span class="ru-pts">{`${t.donePoints}/${t.points} pts`}</span>}
    </div>
  );
}

function Flags({ s, self, asOf }: { s: Summary; self: WorkItem | null; asOf: string }) {
  const own = self !== null && isLate(self, asOf);
  return (
    <div class="ru-flags">
      {s.blocked > 0 && <Badge text={`${s.blocked} blocked`} kind="blocked" title="Blocked items in this subtree" />}
      {s.deps > 0 && <Badge text={`${s.deps} ext dep`} kind="dep" title="Open external dependencies in this subtree" />}
      {s.late > 0 && (
        <Badge text={own ? 'late' : `${s.late} late`} kind="late" title="Target date passed and not done" />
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
      <span class="ru-hint" aria-live="polite">
        <button
          type="button"
          class="ru-hint-btn"
          title="When will this be done? Loads the backlog history, once for all rows."
          aria-label={`Forecast ${it.title}`}
          onClick={(e) => {
            e.stopPropagation();
            onStart();
          }}
          onKeyDown={(e) => e.stopPropagation()}
        >
          Forecast
        </button>
      </span>
    );
  if (state === 'loading')
    return (
      <span class="ru-hint" aria-live="polite">
        Forecasting…
      </span>
    );
  return (
    <span class="ru-hint" aria-live="polite" title={state.title}>
      {state.text}
    </span>
  );
}

interface RowOpts {
  /** The row's key in the list. */
  key: string;
  depth: number;
  kind: 'group' | 'card' | 'leaf';
  item: WorkItem | null;
  title: string;
  /** Undefined: no chevron. */
  expanded?: boolean;
  onToggle?: () => void;
  dim?: boolean;
  note?: string;
  /** A fold row ("3 done cards"). */
  fold?: boolean;
  /**
   * A group's header: a click anywhere on the row (but on the title, which opens the item) and
   * Enter or Space on the focused row fold or unfold it. Its value names the row.
   */
  rowToggles?: string;
  /** The cells after the name. */
  cells?: ComponentChildren;
}

function RollupView({ ctx, actions, handle }: Props) {
  const { model, profile, asOf } = ctx;
  const { visible, sel } = useViewHandle(handle);
  const selected = sel.id;
  const [collapsedGroups, setCollapsedGroups] = useState(() => new Set<string>());
  const [expandedCards, setExpandedCards] = useState(() => new Set<number>());
  const [expandedFolds, setExpandedFolds] = useState(() => new Set<string>());
  const [hideDone, setHideDone] = useState(true);
  const [hints, setHints] = useState(() => new Map<number, HintState>());
  const list = useRef<HTMLDivElement>(null);

  // Per data update: the tree, each card's descendants and the summaries that do not depend on the filter.
  const { kids, columnOf, unplannedIdx, flat, infoOf, summaryOf, cardSummary, leafSummary } = useMemo(() => {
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
    return {
      kids,
      columnOf,
      unplannedIdx,
      flat: model.groupLevel === model.cardLevel,
      infoOf,
      summaryOf,
      cardSummary: (card: WorkItem): Summary =>
        cached(cards, card, () => summaryOf(infoOf(card).work, infoOf(card).subtree)),
      leafSummary: (it: WorkItem): Summary => cached(leaves, it, () => summaryOf([it], [it])),
    };
  }, [ctx]);

  // On `sel`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    if (sel.id === null) return;
    list.current?.querySelector<HTMLElement>('.ru-selected')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  const startHint = (it: WorkItem): void => {
    setHints((m) => new Map(m).set(it.id, 'loading'));
    void itemForecast(ctx, actions, it).then((r) => {
      const done: HintState = 'note' in r ? { text: 'no forecast', title: r.note } : forecastHint(r);
      setHints((m) => new Map(m).set(it.id, done));
    });
  };

  const span = (s: Summary, forecastOf: WorkItem | null = null) => {
    const a = s.first !== null ? (model.columns[s.first]?.name ?? '') : '';
    const b = s.last !== null ? (model.columns[s.last]?.name ?? '') : '';
    return (
      <div class="ru-span">
        {s.first !== null && s.last !== null && (a === b ? a : `${a} → ${b}`)}
        {s.unplanned && <Badge text="unplanned" kind="unplanned" title="Open work with no sprint" />}
        {forecastOf && canForecast(ctx, forecastOf) && (
          <Hint it={forecastOf} state={hints.get(forecastOf.id)} onStart={() => startHint(forecastOf)} />
        )}
      </div>
    );
  };

  const summaryCells = (s: Summary, item: WorkItem | null, kind: RowOpts['kind']) => (
    <>
      <Progress s={s} />
      <Counts s={s} />
      <Flags s={s} self={item} asOf={asOf} />
      {span(s, kind === 'group' ? item : null)}
    </>
  );

  const row = (o: RowOpts): VNode => {
    const label = o.item ? `${o.item.title} #${o.item.id}` : o.title;
    const toggles = o.expanded !== undefined && o.onToggle !== undefined && o.rowToggles !== undefined;
    const cls =
      `ru-row ru-${o.kind}${o.dim ? ' ru-dim' : ''}` +
      `${o.item && o.item.id === selected ? ' ru-selected' : ''}${toggles ? ' ru-toggles' : ''}${o.fold ? ' ru-fold' : ''}`;
    const onToggle = o.onToggle;
    const it = o.item;
    return (
      <div
        key={o.key}
        class={cls}
        style={{ '--depth': String(o.depth) }}
        data-id={it ? String(it.id) : undefined}
        // The row is the control: one tab stop, its state on the row. The arrow only shows it.
        tabIndex={toggles ? 0 : undefined}
        data-toggle={toggles ? o.rowToggles : undefined}
        aria-expanded={toggles ? (o.expanded ? 'true' : 'false') : undefined}
        aria-label={toggles ? `${o.expanded ? 'Collapse' : 'Expand'} ${label}` : undefined}
        onClick={toggles ? onToggle : undefined}
        onKeyDown={
          toggles
            ? (e) => {
                if (e.target !== e.currentTarget || (e.key !== 'Enter' && e.key !== ' ')) return;
                e.preventDefault();
                onToggle?.();
              }
            : undefined
        }
      >
        <div class="ru-name">
          {toggles ? (
            <span class="ru-chev" aria-hidden="true">
              {o.expanded ? '▾' : '▸'}
            </span>
          ) : o.expanded !== undefined && onToggle ? (
            <button
              type="button"
              class="ru-chev"
              aria-expanded={o.expanded ? 'true' : 'false'}
              aria-label={`${o.expanded ? 'Collapse' : 'Expand'} ${o.title}`}
              onClick={onToggle}
            >
              {o.expanded ? '▾' : '▸'}
            </button>
          ) : (
            <span class="ru-chev-gap" />
          )}
          {it ? (
            <>
              <button
                type="button"
                class="ru-title"
                title={it.title}
                onClick={(e) => {
                  // On a group's row the title opens the item; the rest of the row folds it.
                  e.stopPropagation();
                  actions.select(it.id);
                }}
                onKeyDown={(e) => e.stopPropagation()}
              >
                {it.title}
              </button>
              <span class="ru-id">{`#${it.id}`}</span>
              <StateChip item={it} profile={profile} base="chip ru-state" />
            </>
          ) : (
            <span class="ru-title-plain">{o.title}</span>
          )}
          {o.note && <span class="ru-note">{o.note}</span>}
        </div>
        {o.cells}
      </div>
    );
  };

  const foldRow = (key: string, depth: number, label: string, items: () => VNode[]): VNode[] => {
    const open = expandedFolds.has(key);
    const r = row({
      key: `f:${key}`,
      depth,
      kind: 'leaf',
      item: null,
      title: label,
      expanded: open,
      fold: true,
      onToggle: () => setExpandedFolds((s) => flipped(s, key)),
    });
    return open ? [r, ...items()] : [r];
  };

  const sprintName = (it: WorkItem): string => {
    const c = columnOf(it.iteration);
    return c === unplannedIdx ? 'unplanned' : (model.columns[c]?.name ?? '');
  };

  const leafRow = (it: WorkItem, depth: number): VNode => {
    const s = leafSummary(it);
    const pts = it.points !== null ? `${it.points} pts` : '';
    return row({
      key: `l:${it.id}`,
      depth,
      kind: 'leaf',
      item: it,
      title: it.title,
      cells: (
        <>
          <div />
          <div class="ru-counts">{pts}</div>
          <Flags s={s} self={it} asOf={asOf} />
          <div class="ru-span">{sprintName(it)}</div>
        </>
      ),
    });
  };

  const cardRows = (card: WorkItem, depth: number): VNode[] => {
    const info = infoOf(card);
    const open = expandedCards.has(card.id);
    const expandable = info.desc.length > 0;
    const out = [
      row({
        key: `c:${card.id}`,
        depth,
        kind: 'card',
        item: card,
        title: card.title,
        cells: summaryCells(cardSummary(card), card, 'card'),
        expanded: expandable ? open : undefined,
        onToggle: () => setExpandedCards((s) => flipped(s, card.id)),
      }),
    ];
    if (expandable && open) {
      const openKids = info.desc.filter((d) => !isDone(d));
      for (const d of openKids) out.push(leafRow(d, depth + 1));
      const done = info.desc.length - openKids.length;
      if (done > 0)
        out.push(
          <div key={`d:${card.id}`} class="ru-row ru-doneline" style={{ '--depth': String(depth + 1) }}>
            <div class="ru-name">{`${done} done`}</div>
          </div>,
        );
    }
    return out;
  };

  const cardsWithFold = (cards: WorkItem[], depth: number, key: string): VNode[] => {
    const isFullyDone = (c: WorkItem): boolean => isDone(c) && infoOf(c).work.every(isDone);
    const doneCards = hideDone ? cards.filter(isFullyDone) : [];
    const shown = hideDone ? cards.filter((c) => !isFullyDone(c)) : cards;
    const out = shown.flatMap((c) => cardRows(c, depth));
    if (doneCards.length > 0) {
      out.push(
        ...foldRow(`${key}:done`, depth, plural(doneCards.length, 'done card'), () =>
          doneCards.flatMap((c) => cardRows(c, depth + 1)),
        ),
      );
    }
    return out;
  };

  const forecastText = (work: WorkItem[]): string | null => {
    // The whole project with its teams: each team at its own pace, on its own sprints.
    if (ctx.forecastTeams) {
      const t = teamsForecast(work, ctx.forecastTeams, asOf);
      return t && teamsForecastText(t, asOf);
    }
    const f = forecast(work, model.columns, asOf);
    if (!f) return null;
    const avg = Math.round(f.perSprint * 10) / 10;
    return `≈ ${plural(f.sprints, 'sprint')} left (${f.remaining} ${f.unit} remaining, avg ${avg} ${f.unit}/sprint)`;
  };

  // Per filter: each group's shown cards, summary and forecast (not again for a selection or a fold).
  const groups = useMemo(
    () =>
      model.groups.map((g) => {
        const all = g.cells.flat();
        const cards = all.filter((c) => visible(c.id));
        if (flat) return { g, all, cards, summary: null, forecast: null };
        const works = cards.flatMap((c) => infoOf(c).work);
        const subtree = cards.flatMap((c) => infoOf(c).subtree);
        const own = g.item ? descendantsOf(g.item.id, kids) : [];
        const fallback = cards.length === 0 && all.length === 0 ? (own.length > 0 ? own : g.item ? [g.item] : []) : [];
        const summary = summaryOf(cards.length > 0 ? works : fallback, cards.length > 0 ? subtree : fallback);
        return { g, all, cards, summary, forecast: cards.length > 0 ? forecastText(works) : null };
      }),
    [ctx, visible],
  );

  const out: VNode[] = [];
  let shownCards = 0;
  let allCards = 0;
  for (const { g, all, cards, summary, forecast: text } of groups) {
    allCards += all.length;
    shownCards += cards.length;
    if (flat || !summary) {
      out.push(...cardsWithFold(cards, 0, 'flat'));
      continue;
    }
    const key = g.item ? `g${g.item.id}` : 'g-null';
    const open = !collapsedGroups.has(key);
    const empty = cards.length === 0;
    out.push(
      row({
        key,
        depth: 0,
        kind: 'group',
        item: g.item,
        title: 'Ungrouped',
        cells: summaryCells(summary, g.item, 'group'),
        expanded: open,
        dim: empty,
        note: empty ? (all.length === 0 ? '(no cards)' : '(no matching cards)') : undefined,
        rowToggles: key,
        // `open` is "not in collapsedGroups": folding adds the key, unfolding removes it.
        onToggle: () => setCollapsedGroups((s) => flipped(s, key)),
      }),
    );
    if (open && !empty) {
      if (text)
        out.push(
          <div key={`fc:${key}`} class="ru-row ru-forecast" style={{ '--depth': '1' }}>
            <div class="ru-name">{text}</div>
          </div>,
        );
      out.push(...cardsWithFold(cards, 1, key));
    }
  }

  return (
    <div class="ru-root">
      <div class="ru-bar">
        <label class="ru-check">
          <input type="checkbox" checked={hideDone} onChange={(e) => setHideDone(e.currentTarget.checked)} />
          Hide done
        </label>
        <span class="ru-count-all">{`${shownCards} of ${allCards} cards`}</span>
      </div>
      <div class="ru-row ru-head" role="presentation">
        <div>Item</div>
        <div>Progress</div>
        <div>Done</div>
        <div>Flags</div>
        <div>Sprints</div>
      </div>
      <div class="ru-list" ref={list}>
        {out.length === 0 ? <p class="ru-empty">No items to show.</p> : out}
      </div>
    </div>
  );
}

export function renderRollup(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  return mountContent(container, (handle) => <RollupView ctx={ctx} actions={actions} handle={handle} />);
}
