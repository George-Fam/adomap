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
import { hasDates, isFinished } from '../../domain/sprints';
import '../../styles/sprint.css';
import type { ContentViewProps, SprintViewState, ViewActions, ViewContext } from '../contract';
import {
  classify,
  committed,
  recentAverage,
  sprintIndices,
  summarize,
  velocities,
  type Amount,
  type Summary,
} from '../../domain/sprintReview';
import { nextSprint, shownSprint, sprintSeries } from '../../domain/currentSprint';
import { waitingNow } from '../../domain/linkItems';
import { isBlocked } from '../../domain/workspace';
import { Answer } from './answer';
import { summaryWhy } from './summaryBar';
import { plural as amountOf, pointsAmount } from '../../domain/pace/stats';
import type { PaceInput } from '../../domain/pace/input';
import { countedInput, levelName } from '../../domain/pace/points';
import { unitOf, type BurndownUnit } from '../../domain/pace/unit';
import { EmptyState, NO_ITEMS } from '../shared/ui';
import { PacePanel, sharedHistory } from './pace';
import { parseOverlays, type Overlay } from './pace/overlays';
import { BAR_BUCKETS, BUCKET_LABEL as LABEL } from './summaryBar';
import { SummaryBar } from './summaryBarView';
import type { PaceContext, PacePrefs } from './pace/types';
import { plural, shortRange } from '../shared/format';

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function whose(teams: readonly string[]): string {
  if (teams.length === 0) return 'the';
  if (teams.length > 3) return `the same ${teams.length} teams'`;
  return `${[teams.slice(0, -1).join(', '), ...teams.slice(-1)].filter(Boolean).join(' and ')}'s`;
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
  waiting,
  selected,
  ctx,
  onItem,
}: {
  it: WorkItem;
  finish: string | null;
  waiting: ReadonlySet<number>;
  selected: boolean;
  ctx: ViewContext;
  onItem: (id: number) => void;
}) {
  const { hasField } = useUnits(ctx);
  const bucket = classify(it, finish, ctx.profile, waiting);
  const state = bucket === 'blocked' && !isBlocked(it, ctx.profile) ? `${it.state} · waiting` : it.state;
  return (
    <button
      type="button"
      className={`sprint-item${selected ? ' selected' : ''}`}
      data-id={String(it.id)}
      data-bucket={bucket}
      onClick={() => onItem(it.id)}
    >
      <span className="sprint-item-id">{`#${it.id}`}</span>
      <span className="sprint-item-title" title={it.title}>
        {it.title}
      </span>
      <span className="sprint-item-state" title={state}>
        {state}
      </span>
      {bucket === 'late' && <span className="sprint-item-late">{LABEL.late}</span>}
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
  waiting: ReadonlySet<number>;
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
            waiting={p.waiting}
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
  const unitListeners = new Set<() => void>();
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
      for (const l of [...unitListeners]) l();
    },
    onUnitChange(listener) {
      unitListeners.add(listener);
      return () => unitListeners.delete(listener);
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
  const { hasField, usePoints, val } = useUnits(ctx);
  const unitName = usePoints ? 'Points' : 'Number';
  const sprints = useMemo(() => sprintIndices(model.columns), [model]);
  const selected = sel.id;
  const root = useRef<HTMLDivElement>(null);
  const [paced, setPaced] = useState(() => ({ remember: actions.remember, prefs: pacePrefs(state, actions) }));
  const [paceOpen, setPaceOpen] = useState(paced.prefs.open);
  if (paced.remember !== actions.remember) {
    const next = pacePrefs(state, actions);
    setPaced({ remember: actions.remember, prefs: next });
    setPaceOpen(next.open);
  }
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

  // The summary and By group count the counted level, as the pace charts and the dashboard widget do; the lists show the
  // cards themselves.
  const work = useMemo(() => {
    const cards: PaceInput = {
      model,
      profile,
      links: ctx.links,
      asOf: ctx.asOf,
      calendar: ctx.calendar,
      sprint: 0,
      usePoints: hasField,
      visible,
      units: ctx.units,
    };
    const counted = countedInput(cards, ctx.byId.values());
    const itemsIn = (from: PaceInput, col: number, group: number): WorkItem[] =>
      (from.model.groups[group]?.cells[col] ?? []).filter((it) => from.visible(it.id));
    const all = (from: PaceInput, col: number): WorkItem[] =>
      from.model.groups.flatMap((_, group) => itemsIn(from, col, group));
    return {
      level: counted.model.cardLevel,
      cardsIn: (col: number) => all(cards, col),
      countedIn: (col: number) => all(counted, col),
      groupsIn: (col: number) =>
        counted.model.groups.map(({ item }, group) => ({
          item,
          cards: itemsIn(cards, col, group),
          work: itemsIn(counted, col, group),
        })),
    };
  }, [ctx, model, profile, hasField, visible]);

  // Keyed by iteration path rather than column index so a refresh that adds or drops columns keeps the selection.
  const firstSprint = (): number | null => shownSprint(ctx, visible);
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

  const waiting = useMemo(() => waitingNow(ctx.openItemLinks, profile), [ctx, profile]);
  const perSprint = useMemo(() => {
    const out = new Map<number, Summary>();
    for (const i of sprints)
      out.set(i, summarize(work.countedIn(i), model.columns[i]?.finish ?? null, profile, waiting));
    return out;
  }, [work, sprints, model, profile, waiting]);
  const before = useMemo(
    () =>
      chosen === null
        ? []
        : velocities(model.columns, perSprint, ctx.asOf, chosen, usePoints).filter((v) => v.index < chosen),
    [perSprint, chosen, usePoints, model, ctx.asOf],
  );
  const groupRows = useMemo(() => (chosen === null ? [] : work.groupsIn(chosen)), [work, chosen]);
  const summary = chosen === null ? undefined : perSprint.get(chosen);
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
  const range = shortRange(col.start, col.finish, ctx.asOf, '?');
  const finished = isFinished(col, ctx.asOf);
  const items = work.cardsIn(cur);
  const planned = sprints.some((i) => model.groups.some((g) => (g.cells[i]?.length ?? 0) > 0));
  const level = profile.levels[model.cardLevel]?.name;
  const onItem = (id: number): void => actions.select(id);

  const carry = finished
    ? items.filter((it) => {
        const b = classify(it, finish, profile, waiting);
        return b !== 'done' && b !== 'late' && b !== 'removed';
      })
    : [];
  const allDone =
    carry.length === 0 &&
    items.some((it) => classify(it, finish, profile, waiting) === 'done') &&
    model.groups.every((g) => (g.cells[cur] ?? []).every((it) => visible(it.id)));
  const carryTotal = val(summary.inProgress) + val(summary.blocked) + val(summary.notStarted);

  const amount = (n: number): string => (usePoints ? pointsAmount(n) : amountOf(n, 'item'));
  const planLine = (idx: number, label: string) => {
    const c = model.columns[idx];
    if (!c) return null;
    const plannedHere = val(committed(perSprint.get(idx) ?? summarize([], null, profile)));
    const series = sprintSeries(ctx, idx);
    const used = before.filter((v) => series.alike(v.index)).slice(-3);
    const avg = recentAverage(used.map((v) => v.value));
    const text = `${label}${c.name}: ${amount(plannedHere)} planned`;
    if (avg === null) return <p className="sprint-plan">{`${text} (no finished sprints to compare)`}</p>;
    const over = plannedHere > avg * 1.1;
    const n = used.length;
    const done = n === 1 ? 'done' : 'avg';
    // Sprints shared with other teams are passed over, so these need not be the team's very last ones.
    const from = used[0]?.index ?? 0;
    const passed =
      series.teams.length === 1 &&
      before.some((v) => v.index > from && series.follows(v.index) && !series.alike(v.index));
    const last =
      (n === 1 ? 'last finished sprint' : `last ${n} finished sprints`) +
      (passed ? ' not shared with other teams' : '');
    return (
      <p className={`sprint-plan${over ? ' sprint-plan-over' : ''}`}>
        {`${text} vs ${amount(avg)} ${done} in ${whose(series.teams)} ${last}`}
        {over && ' (above recent pace)'}
      </p>
    );
  };
  const nextIdx = nextSprint(model.columns, cur, sprintSeries(ctx, cur));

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
            ctx.byId.size === 0
              ? NO_ITEMS
              : planned
                ? 'No cards in this sprint (with the current filters).'
                : `No ${level ?? 'cards at this level'} are planned in any sprint. Sprints usually hold a lower level: pick one in Cards.`
          }
        />
      )}
      <SummaryBar
        summary={summary}
        usePoints={usePoints}
        why={summaryWhy(ctx, work.level)}
        answer={<Answer ctx={pace} charts={paceOpen} />}
      />
      <section className="sprint-section">
        <h3>By group</h3>
        <Accordion
          multiple
          collapsible
          openItems={openGroups}
          onToggle={(_, data) => setOpenGroups(data.openItems.map(String))}
        >
          {groupRows.map(({ item, cards, work: gw }) => {
            if (cards.length === 0 && gw.length === 0) return null;
            const key = item?.id ?? null;
            return (
              <GroupRow
                key={String(key)}
                groupKey={key}
                name={item ? `#${item.id} ${item.title}` : 'Ungrouped'}
                summary={summarize(gw, finish, profile, waiting)}
                nTitle={work.level === model.cardLevel ? undefined : `${unitName} of ${levelName(profile, work.level)}`}
                items={cards.length > 0 ? cards : gw}
                finish={finish}
                waiting={waiting}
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
          <h3>{`Carried over (${plural(carry.length, 'item')}${usePoints ? `, ${pointsAmount(carryTotal)}` : ''})`}</h3>
          {carry.length === 0 && (
            <p className="sprint-muted">Nothing left open.{allDone && " You're not gonna carry that weight."}</p>
          )}
          <div className="sprint-list">
            {carry.map((it) => (
              <ItemRow
                key={it.id}
                it={it}
                finish={finish}
                waiting={waiting}
                selected={it.id === selected}
                ctx={ctx}
                onItem={onItem}
              />
            ))}
          </div>
        </section>
      )}
      <section className="sprint-section">
        <h3>Plan</h3>
        {planLine(cur, '')}
        {nextIdx !== null
          ? planLine(nextIdx, 'Next: ')
          : hasDates(col) && <p className="sprint-plan">No next sprint is planned.</p>}
      </section>
      <PacePanel
        ctx={pace}
        open={paceOpen}
        onOpenChange={(open) => {
          setPaceOpen(open);
          prefs.onOpenChange(open);
        }}
      />
    </div>
  );
}
