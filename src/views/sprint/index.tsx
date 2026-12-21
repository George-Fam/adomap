import { useEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { WorkItem } from '../../api/generated/WorkItem';
import { isFinished } from '../../domain/sprints';
import '../../styles/sprint.css';
import type { ContentView, SprintViewState, ViewActions, ViewContext } from '../contract';
import {
  classify,
  committed,
  defaultSprint,
  recentAverage,
  sprintIndices,
  summarize,
  velocities,
  type Amount,
  type Summary,
} from '../../domain/sprintReview';
import { levelNoun, pointedInput, pointedWork } from '../../domain/pace/points';
import { renderPace, sharedHistory } from './pace';
import { parseOverlays, type Overlay } from './pace/overlays';
import { BAR_BUCKETS, BUCKET_LABEL as LABEL, renderSummaryBar } from './summaryBar';
import type { PacePrefs } from './pace/types';
import { isoDay, plural } from '../shared/format';
import { Imperative, mountContent, useViewHandle, type ViewHandle } from '../shared/preact';

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

type HistoryFn = ReturnType<typeof sharedHistory>;

/** What `renderSprint` hands the component, and the setters the `ContentView` calls. */
interface Props {
  ctx: ViewContext;
  actions: ViewActions;
  state: SprintViewState;
  history: HistoryFn;
  prefs: PacePrefs;
  handle: ViewHandle;
}

/** The measures of a sprint: points or items, per the profile. */
function useUnits(ctx: ViewContext) {
  const usePoints = ctx.profile.fields.points !== null;
  return { usePoints, unit: usePoints ? 'pts' : 'items', val: (a: Amount): number => (usePoints ? a.points : a.count) };
}

function ItemRow({
  it,
  finish,
  selected,
  ctx,
  onItem,
}: {
  it: WorkItem;
  finish: string | null;
  selected: boolean;
  ctx: ViewContext;
  onItem: (id: number) => void;
}) {
  const { usePoints } = useUnits(ctx);
  return (
    <button
      type="button"
      class={`sprint-item${selected ? ' selected' : ''}`}
      data-id={String(it.id)}
      data-bucket={classify(it, finish, ctx.profile)}
      onClick={() => onItem(it.id)}
    >
      <span class="sprint-item-id">{`#${it.id}`}</span>
      <span class="sprint-item-title">{it.title}</span>
      <span class="sprint-item-state">{it.state}</span>
      {usePoints && it.points !== null && <span class="sprint-item-pts">{`${fmt(it.points)} pts`}</span>}
    </button>
  );
}

function Bar({ s, ctx }: { s: Summary; ctx: ViewContext }) {
  const { val } = useUnits(ctx);
  const total = BAR_BUCKETS.reduce((n, k) => n + val(s[k]), 0);
  return (
    <div class="sprint-bar" role="img" aria-label={BAR_BUCKETS.map((k) => `${LABEL[k]} ${fmt(val(s[k]))}`).join(', ')}>
      {BAR_BUCKETS.filter((k) => val(s[k]) > 0 && total > 0).map((k) => (
        <span key={k} class={`sprint-seg sprint-seg-${k}`} style={{ '--w': `${(val(s[k]) / total) * 100}%` }} />
      ))}
    </div>
  );
}

/**
 * A "By group" row. Its open state is its own (toggling redraws this row only), kept in
 * `expanded` so it survives the sprint changing and the row leaving and coming back.
 */
function GroupRow(p: {
  groupKey: number | null;
  name: string;
  summary: Summary;
  nTitle?: string;
  items: WorkItem[];
  finish: string | null;
  expanded: Set<number | null>;
  selected: number | null;
  ctx: ViewContext;
  onItem: (id: number) => void;
}) {
  const [open, setOpen] = useState(() => p.expanded.has(p.groupKey));
  const { val, unit } = useUnits(p.ctx);
  const toggle = (): void => {
    if (open) p.expanded.delete(p.groupKey);
    else p.expanded.add(p.groupKey);
    setOpen(!open);
  };
  const gs = p.summary;
  return (
    <div class="sprint-group">
      <button type="button" class="sprint-group-head" aria-expanded={open} onClick={toggle}>
        <span class="sprint-caret">{open ? '▾' : '▸'}</span>
        <span class="sprint-group-name">{p.name}</span>
        <Bar s={gs} ctx={p.ctx} />
        <span class="sprint-group-n" title={p.nTitle}>
          {`${fmt(val(gs.done) + val(gs.late))} / ${fmt(val(committed(gs)))} ${unit}`}
        </span>
      </button>
      {open && (
        <div class="sprint-list">
          {p.items.map((it) => (
            <ItemRow
              key={it.id}
              it={it}
              finish={p.finish}
              selected={it.id === p.selected}
              ctx={p.ctx}
              onItem={p.onItem}
            />
          ))}
        </div>
      )}
    </div>
  );
}

function SprintView({ ctx, actions, state, history, prefs, handle }: Props) {
  const { model, profile } = ctx;
  const { usePoints, unit, val } = useUnits(ctx);
  const sprints = useMemo(() => sprintIndices(model.columns), [model]);
  const { visible, sel } = useViewHandle(handle);
  const selected = sel.id;
  const expanded = useRef(new Set<number | null>()).current;
  const root = useRef<HTMLDivElement>(null);

  // Everything that depends on the filters only (not on the sprint shown or the selection).
  const work = useMemo(() => {
    const cardsIn = (col: number, group?: number): WorkItem[] => {
      const out: WorkItem[] = [];
      model.groups.forEach((g, gi) => {
        if (group !== undefined && gi !== group) return;
        for (const it of g.cells[col] ?? []) if (visible(it.id)) out.push(it);
      });
      return out;
    };
    // The summary counts the level below the cards that carries the story points when the cards
    // have none, as the pace charts and the dashboard widget do (`pointedInput`).
    const pointed = usePoints
      ? pointedInput(
          { model, profile, links: ctx.links, asOf: ctx.asOf, calendar: ctx.calendar, sprint: 0, usePoints, visible },
          ctx.byId.values(),
        )
      : null;
    const pointedLevel = pointed && pointed.model.cardLevel !== model.cardLevel ? pointed : null;
    /** The summary's items in column `col` and what they are called. */
    const summaryWork = (col: number): { items: WorkItem[]; noun?: (n: number) => string } => {
      if (!pointedLevel) return { items: cardsIn(col) };
      const items = (pointedLevel.model.groups[0]?.cells[col] ?? []).filter((it) => pointedLevel.visible(it.id));
      const level = pointedLevel.model.cardLevel;
      return { items, noun: (n) => levelNoun(profile, level, n) };
    };
    /**
     * The By group rows' work in column `col`: each group's cards, and what its summary counts (the
     * cards, or their items of the pointed level as the summary counts them, `pointedWork`). Pointed
     * items with no card ancestor in any group go to the Ungrouped row, so the rows add up to the summary.
     */
    const groupWork = (col: number): { gi: number | null; cards: WorkItem[]; work: WorkItem[] }[] => {
      const rows = model.groups.map((_, gi) => ({
        gi: gi as number | null,
        cards: cardsIn(col, gi),
        work: [] as WorkItem[],
      }));
      if (!pointedLevel) {
        for (const r of rows) r.work = r.cards;
        return rows;
      }
      const inCol = summaryWork(col).items;
      const placed = new Set<number>();
      model.groups.forEach((g, gi) => {
        const cards = new Set(g.cells.flatMap((c) => c.map((it) => it.id)));
        const under = new Set((pointedWork(profile, model, ctx.byId.values(), cards)?.items ?? []).map((it) => it.id));
        const row = rows[gi];
        if (!row) return;
        row.work = inCol.filter((it) => under.has(it.id) && !placed.has(it.id));
        for (const it of row.work) placed.add(it.id);
      });
      const rest = inCol.filter((it) => !placed.has(it.id));
      if (rest.length > 0) {
        const ungrouped = rows.find((r) => r.gi !== null && model.groups[r.gi]?.item === null);
        if (ungrouped) ungrouped.work.push(...rest);
        else rows.push({ gi: null, cards: [], work: rest });
      }
      return rows;
    };
    return { cardsIn, pointedLevel, summaryWork, groupWork };
  }, [ctx, visible]);

  const [chosen, setChosen] = useState<number | null>(() => {
    const remembered = sprints.find((i) => model.columns[i]?.path === state.sprint);
    const openIn = model.columns.map((_, i) =>
      work.cardsIn(i).some((it) => it.state_category !== 'completed' && it.state_category !== 'removed'),
    );
    return remembered ?? defaultSprint(model.columns, ctx.asOf, openIn);
  });

  /** The Sprint view's selection path: the picker, the arrows and the pace charts all end here. */
  const go = (i: number): void => {
    if (i === chosen || !sprints.includes(i)) return;
    setChosen(i);
    const path = model.columns[i]?.path;
    if (path) actions.remember?.({ sprint: path });
  };

  // On `sel`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    for (const b of root.current?.querySelectorAll<HTMLElement>('.sprint-item.selected') ?? [])
      b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  // Kept across selections: every sprint's summary (for the plan lines) and the shown sprint's groups.
  const perSprint = useMemo(() => {
    const out = new Map<number, Summary>();
    for (const i of sprints)
      out.set(i, summarize(work.summaryWork(i).items, model.columns[i]?.finish ?? null, profile));
    return out;
  }, [work, sprints]);
  const before = useMemo(
    () =>
      chosen === null
        ? []
        : velocities(model.columns, perSprint, ctx.asOf, chosen, usePoints)
            .filter((v) => v.index < chosen)
            .map((v) => v.value),
    [perSprint, chosen, usePoints],
  );
  const groupRows = useMemo(() => (chosen === null ? [] : work.groupWork(chosen)), [work, chosen]);

  const col = chosen === null ? undefined : model.columns[chosen];
  if (chosen === null || !col)
    return (
      <div class="sprint-root">{chosen === null && <p class="sprint-empty">No iterations in this project.</p>}</div>
    );
  const cur = chosen;
  const finish = col.finish;
  const pos = sprints.indexOf(cur);
  const range = [col.start, col.finish].map((d) => isoDay(d, '?')).join(' to ');
  const finished = isFinished(col, ctx.asOf);
  const items = work.cardsIn(cur);
  const planned = sprints.some((i) => model.groups.some((g) => (g.cells[i]?.length ?? 0) > 0));
  const level = profile.levels[model.cardLevel]?.name;
  const sum = work.summaryWork(cur);
  const onItem = (id: number): void => actions.select(id);

  // Carry-over.
  const carry = finished
    ? items.filter((it) => {
        const b = classify(it, finish, profile);
        return b !== 'done' && b !== 'late' && b !== 'removed';
      })
    : [];
  const carryTotal = carry.reduce((n, it) => n + (usePoints ? (it.points ?? 0) : 1), 0);

  // Plan: on the level the summary counts (`summaryWork`): the cards, or their items that carry the points.
  const avg = recentAverage(before);
  const planLine = (idx: number, label: string) => {
    const c = model.columns[idx];
    if (!c) return null;
    const plannedHere = val(committed(perSprint.get(idx) ?? summarize([], null, profile)));
    if (avg === null)
      return (
        <p class="sprint-plan">{`${label}${c.name}: planned ${fmt(plannedHere)} ${unit} (no finished sprints to compare)`}</p>
      );
    const over = plannedHere > avg * 1.1;
    return (
      <p class={`sprint-plan${over ? ' sprint-plan-over' : ''}`}>
        {`${label}${c.name}: planned ${fmt(plannedHere)} ${unit} vs avg ${fmt(avg)} ${unit} done (last ${Math.min(3, before.length)})`}
        {over && ' - above recent pace'}
      </p>
    );
  };
  const nextIdx = sprints[pos + 1];
  const pl = work.pointedLevel;

  return (
    <div class="sprint-root" ref={root}>
      <div class="sprint-head">
        <button
          type="button"
          class="sprint-nav"
          title="Previous sprint"
          aria-label="Previous sprint"
          disabled={pos <= 0}
          onClick={() => go(sprints[pos - 1] ?? cur)}
        >
          ‹
        </button>
        <select
          class="sprint-select"
          aria-label="Sprint"
          value={String(cur)}
          onChange={(e) => go(Number(e.currentTarget.value))}
        >
          {sprints.map((i) => (
            <option key={i} value={String(i)}>
              {model.columns[i]?.name ?? ''}
            </option>
          ))}
        </select>
        <button
          type="button"
          class="sprint-nav"
          title="Next sprint"
          aria-label="Next sprint"
          disabled={pos < 0 || pos >= sprints.length - 1}
          onClick={() => go(sprints[pos + 1] ?? cur)}
        >
          ›
        </button>
        <span class="sprint-range">{col.start || col.finish ? range : 'no dates'}</span>
        <span class="sprint-status">{finished ? 'finished' : ''}</span>
      </div>
      {items.length === 0 && (
        <p class="sprint-empty">
          {planned
            ? 'No cards in this sprint (with the current filters).'
            : `No ${level ?? 'cards at this level'} are planned in any sprint. Sprints usually hold a lower level: pick one in Cards.`}
        </p>
      )}
      {/* Summary: the committed total and a bar of it by status (shared with the dashboard widget). */}
      <Imperative
        deps={[work, cur]}
        build={(host) => host.append(renderSummaryBar(summarize(sum.items, finish, profile), usePoints, sum.noun))}
      />
      {/* Pace charts: imperative, drawn again only when the sprint or the filters change. */}
      <Imperative
        deps={[ctx, visible, cur]}
        build={(host) =>
          renderPace(host, {
            view: ctx,
            sprint: cur,
            usePoints,
            visible,
            selectSprint: go,
            actions,
            setCardLevel: (l) => actions.setCardLevel(l),
            history,
            prefs,
          }).destroy
        }
      />
      <section class="sprint-section">
        <h3>By group</h3>
        {groupRows.map(({ gi, cards, work: gw }) => {
          if (cards.length === 0 && gw.length === 0) return null;
          const g = gi === null ? undefined : model.groups[gi];
          const key = g?.item?.id ?? null;
          return (
            <GroupRow
              key={String(key)}
              groupKey={key}
              name={g?.item ? `#${g.item.id} ${g.item.title}` : 'Ungrouped'}
              summary={summarize(gw, finish, profile)}
              nTitle={pl ? `Points of ${levelNoun(profile, pl.model.cardLevel, 2)}` : undefined}
              items={cards.length > 0 ? cards : gw}
              finish={finish}
              expanded={expanded}
              selected={selected}
              ctx={ctx}
              onItem={onItem}
            />
          );
        })}
      </section>
      {finished && (
        <section class="sprint-section">
          <h3>{`Carried over (${plural(carry.length, 'item')}, ${fmt(carryTotal)} ${unit})`}</h3>
          {carry.length === 0 && <p class="sprint-muted">Nothing left open.</p>}
          <div class="sprint-list">
            {carry.map((it) => (
              <ItemRow key={it.id} it={it} finish={finish} selected={it.id === selected} ctx={ctx} onItem={onItem} />
            ))}
          </div>
        </section>
      )}
      <section class="sprint-section">
        <h3>Plan</h3>
        {planLine(cur, '')}
        {nextIdx !== undefined && planLine(nextIdx, 'Next: ')}
      </section>
    </div>
  );
}

/**
 * The Sprint view. `state` is what the active project remembers (#58): the sprint shown first and
 * the Pace panel's choices; the view reports a change through `actions.remember`.
 */
export function renderSprint(
  container: HTMLElement,
  ctx: ViewContext,
  actions: ViewActions,
  state: SprintViewState = {},
): ContentView {
  // The Pace choices are the project's: absent ones take the defaults, not another project's.
  let paceOpen = state.pace?.open ?? false;
  let teamsOpen = state.pace?.teamsOpen ?? false;
  let workingOnly = state.pace?.workingOnly ?? false;
  const overlays = parseOverlays(state.pace?.overlays);
  const workingOnlyListeners = new Set<(source: Element | null) => void>();
  const prefs: PacePrefs = {
    get open() {
      return paceOpen;
    },
    onOpenChange(open) {
      paceOpen = open;
      actions.remember?.({ pace: { open } });
    },
    get teamsOpen() {
      return teamsOpen;
    },
    onTeamsOpenChange(open) {
      teamsOpen = open;
      actions.remember?.({ pace: { teamsOpen: open } });
    },
    get workingOnly() {
      return workingOnly;
    },
    toggleWorkingOnly(source) {
      workingOnly = !workingOnly;
      actions.remember?.({ pace: { workingOnly } });
      for (const l of [...workingOnlyListeners]) l(source);
    },
    onWorkingOnlyChange(listener) {
      workingOnlyListeners.add(listener);
      return () => workingOnlyListeners.delete(listener);
    },
    overlays,
    toggleOverlay(overlay: Overlay) {
      if (!overlays.delete(overlay)) overlays.add(overlay);
      actions.remember?.({ pace: { overlays: [...overlays] } });
    },
  };
  /** History answers shared by the pace charts until the next data update rebuilds the view. */
  const history = sharedHistory(actions.loadHistory);
  return mountContent(container, (handle) => (
    <SprintView ctx={ctx} actions={actions} state={state} history={history} prefs={prefs} handle={handle} />
  ));
}
