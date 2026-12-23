import {
  Accordion,
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Button,
  Dropdown,
  Option,
  Tooltip,
} from '@fluentui/react-components';
import { ChevronLeftRegular, ChevronRightRegular } from '@fluentui/react-icons';
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import { isFinished } from '../../domain/sprints';
import '../../styles/sprint.css';
import type { ContentViewProps, SprintViewState, ViewActions, ViewContext } from '../contract';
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
import { summaryWhy } from './summaryBar';
import { pointsAmount } from '../../domain/pace/stats';
import { pointedInput, pointedWork } from '../../domain/pace/points';
import { unitOf, type BurndownUnit } from '../../domain/pace/unit';
import { EmptyState } from '../shared/ui';
import { PacePanel, sharedHistory } from './pace';
import { parseOverlays, type Overlay } from './pace/overlays';
import { BAR_BUCKETS, BUCKET_LABEL as LABEL } from './summaryBar';
import { SummaryBar } from './summaryBarView';
import type { PaceContext, PacePrefs } from './pace/types';
import { isoDay, plural } from '../shared/format';

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function useUnits(ctx: ViewContext) {
  const hasField = ctx.profile.fields.points !== null;
  const usePoints =
    unitOf({ usePoints: hasField, units: ctx.units, team: ctx.team, teams: ctx.forecastTeams }) === 'points';
  return {
    hasField,
    usePoints,
    unit: usePoints ? 'pts' : 'items',
    val: (a: Amount): number => (usePoints ? a.points : a.count),
  };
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
  const { hasField } = useUnits(ctx);
  return (
    <button
      type="button"
      className={`sprint-item${selected ? ' selected' : ''}`}
      data-id={String(it.id)}
      data-bucket={classify(it, finish, ctx.profile)}
      onClick={() => onItem(it.id)}
    >
      <span className="sprint-item-id">{`#${it.id}`}</span>
      <span className="sprint-item-title" title={it.title}>
        {it.title}
      </span>
      <span className="sprint-item-state" title={it.state}>
        {it.state}
      </span>
      {hasField && it.points !== null && <span className="sprint-item-pts">{pointsAmount(it.points)}</span>}
    </button>
  );
}

function Bar({ s, ctx }: { s: Summary; ctx: ViewContext }) {
  const { val } = useUnits(ctx);
  const total = BAR_BUCKETS.reduce((n, k) => n + val(s[k]), 0);
  return (
    // A span: it sits in the group's header button.
    <span
      className="sprint-bar"
      role="img"
      aria-label={BAR_BUCKETS.map((k) => `${LABEL[k]} ${fmt(val(s[k]))}`).join(', ')}
    >
      {BAR_BUCKETS.filter((k) => val(s[k]) > 0 && total > 0).map((k) => (
        <span
          key={k}
          className={`sprint-seg sprint-seg-${k}`}
          style={{ '--w': `${(val(s[k]) / total) * 100}%` } as CSSProperties}
        />
      ))}
    </span>
  );
}

function GroupRow(p: {
  groupKey: number | null;
  name: string;
  summary: Summary;
  nTitle?: string;
  items: WorkItem[];
  finish: string | null;
  selected: number | null;
  ctx: ViewContext;
  onItem: (id: number) => void;
}) {
  const { val, unit } = useUnits(p.ctx);
  const gs = p.summary;
  return (
    <AccordionItem value={String(p.groupKey)} className="sprint-group">
      <AccordionHeader className="sprint-group-head">
        <span className="sprint-group-row">
          <span className="sprint-group-name" title={p.name}>
            {p.name}
          </span>
          <Bar s={gs} ctx={p.ctx} />
          <span className="sprint-group-n" title={p.nTitle}>
            {`${fmt(val(gs.done) + val(gs.late))} / ${fmt(val(committed(gs)))} ${unit}`}
          </span>
        </span>
      </AccordionHeader>
      <AccordionPanel className="sprint-list">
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
      </AccordionPanel>
    </AccordionItem>
  );
}

function pacePrefs(state: SprintViewState, actions: ViewActions): PacePrefs {
  let paceOpen = state.pace?.open ?? false;
  let teamsOpen = state.pace?.teamsOpen ?? false;
  let workingOnly = state.pace?.workingOnly ?? false;
  const overlays = parseOverlays(state.pace?.overlays);
  let unit: BurndownUnit | null = state.pace?.unit ?? null;
  const workingOnlyListeners = new Set<(source: Element | null) => void>();
  return {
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
    get unit() {
      return unit;
    },
    setUnit(next) {
      unit = next;
      actions.remember?.({ pace: { unit: unit ?? undefined } });
    },
  };
}

export function SprintView({
  ctx,
  actions,
  visible,
  selected: sel,
  memory: state = {},
}: ContentViewProps & { memory?: SprintViewState }) {
  const { model, profile } = ctx;
  const { hasField, usePoints, unit, val } = useUnits(ctx);
  const sprints = useMemo(() => sprintIndices(model.columns), [model]);
  const selected = sel.id;
  const root = useRef<HTMLDivElement>(null);
  const [paced, setPaced] = useState(() => ({ remember: actions.remember, prefs: pacePrefs(state, actions) }));
  if (paced.remember !== actions.remember) setPaced({ remember: actions.remember, prefs: pacePrefs(state, actions) });
  const prefs = paced.prefs;
  const [shared, setShared] = useState(() => ({
    ctx,
    load: actions.loadHistory,
    history: sharedHistory(actions.loadHistory),
  }));
  if (shared.ctx !== ctx || shared.load !== actions.loadHistory)
    setShared({ ctx, load: actions.loadHistory, history: sharedHistory(actions.loadHistory) });
  const history = shared.history;
  const [openGroups, setOpenGroups] = useState<string[]>([]);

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
    const pointed = hasField
      ? pointedInput(
          {
            model,
            profile,
            links: ctx.links,
            asOf: ctx.asOf,
            calendar: ctx.calendar,
            sprint: 0,
            usePoints: hasField,
            visible,
          },
          ctx.byId.values(),
        )
      : null;
    const pointedLevel = pointed && pointed.model.cardLevel !== model.cardLevel ? pointed : null;
    const summaryWork = (col: number): { items: WorkItem[]; level: number } => {
      if (!pointedLevel) return { items: cardsIn(col), level: model.cardLevel };
      const items = (pointedLevel.model.groups[0]?.cells[col] ?? []).filter((it) => pointedLevel.visible(it.id));
      const level = pointedLevel.model.cardLevel;
      return { items, level };
    };
    // Pointed items with no card ancestor go to Ungrouped so the rows add up to the summary.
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
  }, [ctx, model, profile, hasField, visible]);

  // Keyed by iteration path rather than column index so a refresh that adds or drops columns keeps the selection.
  const firstSprint = (): number | null => {
    const openIn = model.columns.map((_, i) =>
      work.cardsIn(i).some((it) => it.state_category !== 'completed' && it.state_category !== 'removed'),
    );
    return defaultSprint(model.columns, ctx.asOf, openIn);
  };
  const [picked, setPicked] = useState<string | null>(() => {
    if (sprints.some((i) => model.columns[i]?.path === state.sprint)) return state.sprint ?? null;
    const i = firstSprint();
    return i === null ? null : (model.columns[i]?.path ?? null);
  });
  const found = sprints.find((i) => model.columns[i]?.path === picked);
  const chosen = found ?? firstSprint();

  const go = useCallback(
    (i: number): void => {
      const path = model.columns[i]?.path;
      if (i === chosen || !sprints.includes(i) || !path) return;
      setPicked(path);
      actions.remember?.({ sprint: path });
    },
    [chosen, sprints, model, actions],
  );

  // On `sel`, not its id: selecting the same item again scrolls to it again.
  useEffect(() => {
    for (const b of root.current?.querySelectorAll<HTMLElement>('.sprint-item.selected') ?? [])
      b.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  const perSprint = useMemo(() => {
    const out = new Map<number, Summary>();
    for (const i of sprints)
      out.set(i, summarize(work.summaryWork(i).items, model.columns[i]?.finish ?? null, profile));
    return out;
  }, [work, sprints, model, profile]);
  const before = useMemo(
    () =>
      chosen === null
        ? []
        : velocities(model.columns, perSprint, ctx.asOf, chosen, usePoints)
            .filter((v) => v.index < chosen)
            .map((v) => v.value),
    [perSprint, chosen, usePoints, model, ctx.asOf],
  );
  const groupRows = useMemo(() => (chosen === null ? [] : work.groupWork(chosen)), [work, chosen]);
  const summary = useMemo(() => {
    if (chosen === null) return null;
    const sum = work.summaryWork(chosen);
    return { s: summarize(sum.items, model.columns[chosen]?.finish ?? null, profile), level: sum.level };
  }, [work, chosen, model, profile]);
  const pace = useMemo<PaceContext | null>(
    () =>
      chosen === null
        ? null
        : {
            view: ctx,
            sprint: chosen,
            usePoints: hasField,
            visible,
            selectSprint: go,
            actions,
            setCardLevel: (l) => actions.setCardLevel(l),
            history,
            prefs,
          },
    [ctx, chosen, hasField, visible, go, actions, history, prefs],
  );

  const col = chosen === null ? undefined : model.columns[chosen];
  if (chosen === null || !col || !pace || !summary)
    return (
      <div className="sprint-root">
        {chosen === null && <EmptyState className="sprint-empty" text="No iterations in this project." />}
      </div>
    );
  const cur = chosen;
  const finish = col.finish;
  const pos = sprints.indexOf(cur);
  const range = [col.start, col.finish].map((d) => isoDay(d, '?')).join(' to ');
  const finished = isFinished(col, ctx.asOf);
  const items = work.cardsIn(cur);
  const planned = sprints.some((i) => model.groups.some((g) => (g.cells[i]?.length ?? 0) > 0));
  const level = profile.levels[model.cardLevel]?.name;
  const onItem = (id: number): void => actions.select(id);

  const carry = finished
    ? items.filter((it) => {
        const b = classify(it, finish, profile);
        return b !== 'done' && b !== 'late' && b !== 'removed';
      })
    : [];
  const carryTotal = carry.reduce((n, it) => n + (usePoints ? (it.points ?? 0) : 1), 0);

  const avg = recentAverage(before);
  const planLine = (idx: number, label: string) => {
    const c = model.columns[idx];
    if (!c) return null;
    const plannedHere = val(committed(perSprint.get(idx) ?? summarize([], null, profile)));
    if (avg === null)
      return (
        <p className="sprint-plan">{`${label}${c.name}: planned ${fmt(plannedHere)} ${unit} (no finished sprints to compare)`}</p>
      );
    const over = plannedHere > avg * 1.1;
    return (
      <p className={`sprint-plan${over ? ' sprint-plan-over' : ''}`}>
        {`${label}${c.name}: planned ${fmt(plannedHere)} ${unit} vs avg ${fmt(avg)} ${unit} done (last ${Math.min(3, before.length)})`}
        {over && ' - above recent pace'}
      </p>
    );
  };
  const nextIdx = sprints[pos + 1];
  const pl = work.pointedLevel;

  return (
    <div className="sprint-root" ref={root}>
      <div className="sprint-head">
        <Tooltip content="Previous sprint" relationship="label">
          <Button
            appearance="subtle"
            icon={<ChevronLeftRegular />}
            disabled={pos <= 0}
            onClick={() => go(sprints[pos - 1] ?? cur)}
          />
        </Tooltip>
        <Dropdown
          className="sprint-select"
          aria-label="Sprint"
          value={col.name}
          selectedOptions={[String(cur)]}
          onOptionSelect={(_, data) => go(Number(data.optionValue))}
        >
          {sprints.map((i) => (
            <Option key={i} value={String(i)}>
              {model.columns[i]?.name ?? ''}
            </Option>
          ))}
        </Dropdown>
        <Tooltip content="Next sprint" relationship="label">
          <Button
            appearance="subtle"
            icon={<ChevronRightRegular />}
            disabled={pos < 0 || pos >= sprints.length - 1}
            onClick={() => go(sprints[pos + 1] ?? cur)}
          />
        </Tooltip>
        <span className="sprint-range">{col.start || col.finish ? range : 'no dates'}</span>
        <span className="sprint-status">{finished ? 'finished' : ''}</span>
      </div>
      {items.length === 0 && (
        <EmptyState
          className="sprint-empty"
          text={
            planned
              ? 'No cards in this sprint (with the current filters).'
              : `No ${level ?? 'cards at this level'} are planned in any sprint. Sprints usually hold a lower level: pick one in Cards.`
          }
        />
      )}
      <SummaryBar summary={summary.s} usePoints={usePoints} why={summaryWhy(ctx, summary.level)} />
      <PacePanel ctx={pace} />
      <section className="sprint-section">
        <h3>By group</h3>
        <Accordion
          multiple
          collapsible
          openItems={openGroups}
          onToggle={(_, data) => setOpenGroups(data.openItems.map(String))}
        >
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
                nTitle={
                  pl && usePoints ? `Points of ${profile.levels[pl.model.cardLevel]?.name ?? 'items'}` : undefined
                }
                items={cards.length > 0 ? cards : gw}
                finish={finish}
                selected={selected}
                ctx={ctx}
                onItem={onItem}
              />
            );
          })}
        </Accordion>
      </section>
      {finished && (
        <section className="sprint-section">
          <h3>{`Carried over (${plural(carry.length, 'item')}, ${fmt(carryTotal)} ${unit})`}</h3>
          {carry.length === 0 && <p className="sprint-muted">Nothing left open.</p>}
          <div className="sprint-list">
            {carry.map((it) => (
              <ItemRow key={it.id} it={it} finish={finish} selected={it.id === selected} ctx={ctx} onItem={onItem} />
            ))}
          </div>
        </section>
      )}
      <section className="sprint-section">
        <h3>Plan</h3>
        {planLine(cur, '')}
        {nextIdx !== undefined && planLine(nextIdx, 'Next: ')}
      </section>
    </div>
  );
}
