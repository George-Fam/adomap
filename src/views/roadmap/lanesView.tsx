import type { WorkItem } from '../../api/generated/WorkItem';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { Profile } from '../../api/generated/Profile';
import {
  Caption1,
  Checkbox,
  Menu,
  MenuButton,
  MenuItemCheckbox,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Toolbar,
} from '@fluentui/react-components';
import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import type { ContentViewProps, GroupKey, MapViewState, ViewActions, ViewContext } from '../contract';
// The lanes use the Roadmap's bar, mark and hatch classes too.
import '../../styles/roadmap.css';
import '../../styles/lanes.css';
import { DAY } from '../../domain/sprints';
import type { Conflict } from '../../domain/roadmapConflicts';
import type { StatusFilter } from '../../domain/workspace';
import { s as svg } from '../shared/chart/svg';
import { NoCards } from '../shared/ui';
import { MONTHS, dayText, partsOf, rangeText } from '../../domain/dates';
import { lastDay } from '../../domain/pace/forecast';
import { SATISFIED_NOTE, arrowMarker } from '../shared/graph';
import { cubicPath } from '../shared/helpers';
import { uid } from '../shared/dom';
import { ConflictsMenu } from './conflicts';
import { linesOverHeadings } from './deps';
import { EdgeButton, showBar, showBarText, useEdges, type Edges, type Spot } from './edge';
import { FoldButtons, groupKey, useFold } from './fold';
import { useRowKeys } from './keys';
import { groupShare, shareOf, type GroupWork, type Share } from '../../domain/pace/progress';
import { GroupHead, groupProgress, type Progress } from './group';
import { targetText, type TargetText } from '../shared/dueText';
import { BlockedMark, UndatedNote, UnknownTargets, waveBadges, type WaveBadges } from './marks';
import {
  buildLanes,
  byStart,
  laneGroups,
  sprintRows,
  type Lane,
  type LaneCard,
  type LaneExtra,
  type LaneLink,
  type LaneSprint,
  type LanesModel,
} from './lanes';
import { CONFLICT_NOTE, laneFacts, laneName, linkFacts, NOT_IN_TEAM } from './facts';
import { BoardTip, type TipOf } from '../shared/boardTip';
import { KEYS_HINT } from '../shared/boardKeys';
import { plainFacts, type CardFacts } from '../shared/cardFacts';
import { DONE_BY_FILTER, showsDone } from '../shared/doneFilter';

export interface LanesInput {
  snapshot: Snapshot;
  wholeProject: boolean;
}

const fmtDay = (t: number, now: number): string => dayText(partsOf(new Date(t)), now);
// `b` is where the last day ends.
const fmtRange = (a: number, b: number, now: number): string =>
  rangeText(partsOf(new Date(a)), partsOf(new Date(lastDay(b))), now);

export function LanesView({
  ctx,
  state,
  status,
  actions,
  input,
  visible,
  selected,
}: ContentViewProps & { state: MapViewState; status: StatusFilter; input: LanesInput }) {
  const data = useMemo(
    () => buildLanes(input.snapshot, ctx.model, ctx.profile, ctx.asOf, input.wholeProject, ctx.units),
    [ctx, input],
  );
  const wave = useMemo(() => waveBadges(ctx.model), [ctx.model]);
  const targetOf = useMemo(() => (c: LaneCard) => targetText(c.card, ctx.sprints, ctx.asOf), [ctx]);
  if (data.cards.length === 0)
    return (
      <div className="rm-root ln-root">
        <NoCards ctx={ctx} actions={actions} />
      </div>
    );
  return (
    <LanesBoard
      data={data}
      byId={ctx.byId}
      profile={ctx.profile}
      wave={wave}
      targetOf={targetOf}
      collapsed={state.collapsed}
      status={status}
      actions={actions}
      visible={visible}
      sel={selected}
    />
  );
}

function LanesBoard({
  data,
  byId,
  profile,
  wave,
  targetOf,
  collapsed,
  status,
  actions,
  visible,
  sel,
}: {
  data: LanesModel;
  byId: ViewContext['byId'];
  profile: Profile;
  wave: WaveBadges;
  targetOf: Paint['targetOf'];
  collapsed: ReadonlySet<GroupKey>;
  status: StatusFilter;
  actions: ViewActions;
  visible: ContentViewProps['visible'];
  sel: ContentViewProps['selected'];
}) {
  const [ownShowDone, setShowDone] = useState(false);
  const showDone = showsDone(ownShowDone, status);
  // Store unticked lane names so unticked lanes stay off across refreshes while new lanes default on.
  const [off, setOff] = useState<ReadonlySet<string>>(() => new Set());
  const [width, setWidth] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);
  const hintId = useId();

  const p = useMemo((): Paint | null => {
    if (width === 0) return null;
    const { axis } = data;
    const last = data.extras[data.extras.length - 1];
    const span = last ? { start: axis.start, end: last.end } : axis;
    const label = width < 1100 ? 200 : 260;
    const days = (span.end - span.start) / DAY;
    const ppd = Math.max(4, (width - label - 4) / days);
    const lanes = data.lanes.filter((l) => !off.has(laneName(l)));
    const matching = data.cards.filter((c) => !off.has(laneName(c.lane)) && visible(c.card.id));
    const cards = matching.filter((c) => showDone || c.open);
    return {
      data,
      wave,
      axis: span,
      ppd,
      label,
      w: Math.round(days * ppd),
      lanes,
      cards,
      matching,
      actions,
      targetOf,
      links: linkIndex(data),
    };
  }, [data, wave, targetOf, actions, width, visible, off, showDone]);

  useLayoutEffect(() => {
    const scroll = scrollRef.current;
    if (!scroll) return;
    let w = scroll.clientWidth || 1000;
    setWidth(w);
    const ro = new ResizeObserver(() => {
      const next = scroll.clientWidth;
      if (next > 0 && Math.abs(next - w) > 1) {
        w = next;
        setWidth(next);
      }
    });
    ro.observe(scroll);
    return () => ro.disconnect();
  }, []);

  const tipOf = useMemo<TipOf>(() => {
    const byId = new Map(p?.cards.map((c) => [c.card.id, c]));
    return (el) => {
      const c = byId.get(Number(el.closest<HTMLElement>('.ln-card')?.dataset['id']));
      if (!p || !c) return null;
      const kind = el.dataset['tip'];
      if (kind === 'needs') return linkFacts(linksOf(p, c).waits, kind);
      if (kind === 'blocks') return linkFacts(linksOf(p, c).holds, kind);
      return factsOf(p, c);
    };
  }, [p]);

  const cardOf = useMemo(() => new Map(p?.cards.map((c) => [c.card.id, c])), [p]);
  const spotOf = (id: number): Spot | null => {
    const c = cardOf.get(id);
    return p && c ? spotIn(p, c) : null;
  };
  // Folding a group takes its rows off the board.
  const rowsKey = useMemo(() => ({ p, collapsed }), [p, collapsed]);
  const edges = useEdges(scrollRef, rowsKey, spotOf);

  const groups = data.groups;
  const foldedGroupOf = (id: number): GroupKey | undefined => {
    const c = cardOf.get(id);
    if (!c || !groups) return undefined;
    const key = groupKey(groups[c.group]);
    return collapsed.has(key) ? key : undefined;
  };
  const jump = useRef<number | null>(null);
  const goTo = (c: Conflict): void => {
    // The other card's group too, otherwise the line has no start and is not drawn.
    const waiting = foldedGroupOf(c.pred);
    if (waiting !== undefined) actions.setGroupsOpen([waiting], true);
    jump.current = c.succ;
    actions.select(c.succ);
  };
  const onFold = useFold({
    selected: sel,
    ready: p !== null,
    foldedGroupOf,
    show: (id) => {
      const scroll = scrollRef.current;
      const row = scroll?.querySelector<HTMLElement>(`.ln-card[data-id="${id}"]`);
      row?.scrollIntoView({ block: jump.current === id ? 'center' : 'nearest' });
      if (scroll && row && jump.current === id) showBar(scroll, row);
      jump.current = null;
    },
    actions,
  });

  const keys = useRowKeys(scrollRef, sel.id);
  const shownLanes = data.lanes.filter((l) => !off.has(laneName(l)));

  return (
    <div className="rm-root ln-root">
      <Toolbar className="rm-toolbar" size="small" aria-label="Roadmap, team lanes">
        <Menu
          checkedValues={{ lanes: shownLanes.map((l) => String(l.index)) }}
          onCheckedValueChange={(_, d) => {
            const on = new Set(d.checkedItems);
            setOff(new Set(data.lanes.filter((l) => !on.has(String(l.index))).map(laneName)));
          }}
        >
          <MenuTrigger disableButtonEnhancement>
            <MenuButton
              appearance="subtle"
              size="small"
            >{`Lanes (${shownLanes.length}/${data.lanes.length})`}</MenuButton>
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              {data.lanes.map((l) => (
                <MenuItemCheckbox
                  key={l.index}
                  name="lanes"
                  value={String(l.index)}
                  className={`ln-item ${laneClass(l)}`}
                  title={l.other ? 'Items not in a selected team' : l.team}
                  icon={<span className="ln-swatch" />}
                  secondaryContent={cadenceOf(l.sprints) || undefined}
                >
                  {laneName(l)}
                </MenuItemCheckbox>
              ))}
            </MenuList>
          </MenuPopover>
        </Menu>
        <Checkbox
          label="Show done"
          checked={showDone}
          disabled={status === 'done'}
          title={status === 'done' ? DONE_BY_FILTER : undefined}
          onChange={(_, d) => setShowDone(d.checked === true)}
        />
        <Caption1 className="rm-count">{p ? `${p.cards.length} of ${data.cards.length}` : null}</Caption1>
        <ConflictsMenu
          conflicts={data.conflicts}
          shown={(id) => cardOf.has(id)}
          byId={byId}
          daysOf={data.daysOf}
          onPick={goTo}
        />
        <UnknownTargets n={p?.cards.filter((c) => targetOf(c)?.day.why).length ?? 0} />
        {groups && <FoldButtons keys={groups.map(groupKey)} collapsed={collapsed} actions={actions} />}
        {data.undated && <UndatedNote planned={data.extras.some((x) => x.path !== null)} />}
        {data.links.some((l) => !l.open) && <Caption1 className="rm-count">{SATISFIED_NOTE}</Caption1>}
      </Toolbar>
      <div
        className={`rm-scroll ln-scroll${data.groups ? ' rm-grouped' : ''}`}
        // Only a place for the focus when no card is left: the Tab stop is one of the cards.
        tabIndex={-1}
        role="region"
        aria-label="Roadmap, team lanes"
        aria-describedby={hintId}
        ref={scrollRef}
        {...keys}
        style={p ? ({ '--ln-label': `${p.label}px`, '--ln-w': `${p.w}px` } as CSSProperties) : undefined}
      >
        {p && <Body p={p} edges={edges} collapsed={collapsed} onFold={onFold} selected={sel.id} />}
      </div>
      <span id={hintId} hidden>
        {KEYS_HINT}
      </span>
      <BoardTip board={scrollRef} profile={profile} tipOf={tipOf} />
    </div>
  );
}

function cadenceOf(sprints: readonly LaneSprint[]): string {
  const weeks = new Set(sprints.map((s) => Math.round((s.end - s.start) / (7 * DAY))));
  const [w] = [...weeks];
  return weeks.size === 1 && w !== undefined && w > 0 ? `${w}-week sprints` : '';
}

function laneClass(l: Lane): string {
  return l.other ? 'ln-other' : `ln-t${l.index % 6}`;
}

interface Paint {
  data: LanesModel;
  wave: WaveBadges;
  axis: { start: number; end: number };
  ppd: number;
  label: number;
  w: number;
  lanes: Lane[];
  cards: LaneCard[];
  // Every card that passes the filters, done ones included: progress covers them all.
  matching: LaneCard[];
  actions: ViewActions;
  targetOf: (c: LaneCard) => TargetText | null;
  links: Map<LaneCard, { waits: LaneLink[]; holds: LaneLink[] }>;
}

// Only on the dated part of the axis: past it, it would only widen the board.
const showsToday = ({ data }: Paint): boolean => data.now >= data.axis.start && data.now <= data.axis.end;

const X = (p: Paint, t: number): number => Math.round(((t - p.axis.start) / DAY) * p.ppd);

function spotIn(p: Paint, c: LaneCard): Spot | null {
  const { from, to } = c;
  if (from === null || to === null) {
    const x = p.data.extras.find((e) => e.path === null);
    return x
      ? { bar: [X(p, x.start), X(p, x.end)], name: x.name, title: showBarText(x.name, x.name), marks: [] }
      : null;
  }
  const spans = [...c.lane.sprints, ...p.data.extras];
  // A card can sit in the sprint of a team that is no lane: then the dates name the place.
  const first = spans.find((s) => s.start === from)?.name ?? fmtDay(from, p.data.now);
  const last = spans.find((s) => s.end === to)?.name ?? fmtDay(lastDay(to), p.data.now);
  return { bar: [X(p, from), X(p, to)], name: first, title: showBarText(first, last), marks: [] };
}

const TODAY_W = 104;
const MONTH_W = 36;
const YEAR_W = 64;

// The label stands on the middle of the line, or else on the side where it covers no month name. Only the name of its
// own month may go, because the label says it.
function todayLabel(at: number, width: number, months: ReadonlyArray<readonly [number, number]>): number {
  const own = months.filter(([a]) => a <= at).length - 1;
  const places = [at - TODAY_W / 2, at - TODAY_W, at].filter((x) => x >= 0 && x + TODAY_W <= width);
  const free = (x: number, but: number): boolean =>
    months.every(([a, b], i) => i === but || b <= x || a >= x + TODAY_W);
  return (
    places.find((x) => free(x, -1)) ??
    places.find((x) => free(x, own)) ??
    Math.max(0, Math.min(at - TODAY_W / 2, width - TODAY_W))
  );
}

function TopAxis({ p }: { p: Paint }) {
  if (p.data.undated)
    return (
      <div className="ln-track">
        {p.data.extras.map((x) => (
          <ExtraCell key={x.start} p={p} x={x} />
        ))}
      </div>
    );
  const ticks: Array<{ t: number; text: string }> = [];
  const d = new Date(p.axis.start);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  for (; d.getTime() < p.data.axis.end; d.setMonth(d.getMonth() + 1)) {
    ticks.push({
      t: d.getTime(),
      text: `${MONTHS[d.getMonth()] ?? ''}${d.getMonth() === 0 ? ` ${d.getFullYear()}` : ''}`,
    });
  }
  const months = ticks.map(({ t, text }) => {
    const x = Math.max(0, X(p, t));
    return { t, text, x, end: x + (text.length > 3 ? YEAR_W : MONTH_W) };
  });
  const label = showsToday(p)
    ? todayLabel(
        X(p, p.data.now),
        p.w,
        months.map(({ x, end }) => [x, end]),
      )
    : null;
  return (
    <div className="ln-track">
      {months.map(({ t, text, x, end }) => (
        <span key={t} className="ln-month" style={{ left: `${x}px` }}>
          {/* Not half a name next to the label. */}
          {label !== null && x < label + TODAY_W && end > label ? null : text}
        </span>
      ))}
      {label !== null && (
        <span className="ln-todaylabel" style={{ left: `${label}px`, width: `${TODAY_W}px` }}>
          {`Today, ${fmtDay(p.data.now, p.data.now)}`}
        </span>
      )}
    </div>
  );
}

const box = (p: Paint, start: number, end: number): { left: string; width: string } => ({
  left: `${X(p, start)}px`,
  width: `${X(p, end) - X(p, start)}px`,
});

type Narrow = { p: Paint | null; keys: ReadonlySet<string> };

function SprintCells({
  p,
  l,
  narrow,
  spans,
}: {
  p: Paint;
  l: Lane;
  narrow: Narrow;
  spans: RefObject<Map<string, HTMLElement>>;
}) {
  const { rows, count } = sprintRows(l.sprints);
  const stacked = count > 1;
  return (
    <div className={`ln-track ln-sprints${stacked ? ' ln-stacked' : ''}`}>
      {l.sprints.map((s) => {
        const key = `${l.index}:${s.path}`;
        const cur = p.data.now >= s.start && p.data.now < s.end;
        return (
          <div
            key={s.path}
            className={`ln-sprint${cur ? ' ln-cur' : ''}`}
            style={
              stacked
                ? { ...box(p, s.start, s.end), top: `calc(${rows.get(s.path) ?? 0} * var(--ln-line))` }
                : box(p, s.start, s.end)
            }
            title={`${l.team}: ${s.name}, ${fmtRange(s.start, s.end, p.data.now)}`}
          >
            <b>{s.name}</b>
            {!stacked && (
              <span
                ref={(e) => {
                  if (e) spans.current.set(key, e);
                  else spans.current.delete(key);
                }}
                data-from={fmtDay(s.start, p.data.now)}
              >
                {narrow.p === p && narrow.keys.has(key)
                  ? fmtDay(s.start, p.data.now)
                  : fmtRange(s.start, s.end, p.data.now)}
              </span>
            )}
          </div>
        );
      })}
      {!p.data.undated && p.data.extras.map((x) => <ExtraCell key={`x${x.start}`} p={p} x={x} />)}
    </div>
  );
}

function ExtraCell({ p, x }: { p: Paint; x: LaneExtra }) {
  return (
    <div className="ln-sprint ln-extra" style={box(p, x.start, x.end)} title={x.name}>
      <b>{x.name}</b>
    </div>
  );
}

function Bands({ p, l }: { p: Paint; l: Lane }) {
  return (
    <div className="ln-bands">
      {l.sprints.map((s) => (
        <i
          key={s.path}
          className={p.data.now >= s.start && p.data.now < s.end ? 'ln-curband' : ''}
          style={box(p, s.start, s.end)}
        />
      ))}
      {p.data.extras.map((x) => (
        <i key={`x${x.start}`} className="ln-extraband" style={box(p, x.start, x.end)} />
      ))}
    </div>
  );
}

const NO_LINKS = { waits: [] as LaneLink[], holds: [] as LaneLink[] };

function linkIndex(data: LanesModel): Paint['links'] {
  const out: Paint['links'] = new Map();
  const of = (c: LaneCard) => {
    let e = out.get(c);
    if (!e) {
      e = { waits: [], holds: [] };
      out.set(c, e);
    }
    return e;
  };
  for (const l of data.links) {
    if (!l.open) continue;
    of(l.succ).waits.push(l);
    of(l.pred).holds.push(l);
  }
  return out;
}

function linksOf(p: Paint, c: LaneCard): { waits: LaneLink[]; holds: LaneLink[] } {
  return p.links.get(c) ?? NO_LINKS;
}

const pctOf = (c: LaneCard): string => `${Math.round(c.d.pct * 100)}%`;

function factsOf(p: Paint, c: LaneCard): CardFacts {
  const { waits, holds } = linksOf(p, c);
  return laneFacts(c, waits, holds, p.targetOf(c));
}

function CardBar({ c, p, edges }: { c: LaneCard; p: Paint; edges: Edges }) {
  const select = (): void => p.actions.select(c.card.id);
  const open = (): void => p.actions.openItem(c.card.id);
  const text = plainFacts(factsOf(p, c));
  if (c.from === null || c.to === null) {
    const col = p.data.extras.find((x) => x.path === null);
    return (
      <div className="ln-track ln-cardtrack">
        <EdgeButton id={c.card.id} edges={edges} />
        <button
          className="rm-hatch ln-hatch"
          type="button"
          data-tip="card"
          aria-label={text}
          style={
            col
              ? { right: 'auto', left: `${X(p, col.start) + 1}px`, width: `${X(p, col.end) - X(p, col.start) - 2}px` }
              : undefined
          }
          onClick={select}
          onDoubleClick={open}
        >
          Unplanned
        </button>
      </div>
    );
  }
  const { waits, holds } = linksOf(p, c);
  const depMark = (list: LaneLink[], word: 'needs' | 'blocks') => {
    if (!list.length) return null;
    const clash = list.some((l) => l.clash);
    return (
      <span className={`rm-mark ln-dep${clash ? ' ln-clash' : ''}`} data-tip={word}>{`${word} ${list.length}`}</span>
    );
  };
  return (
    <div className="ln-track ln-cardtrack">
      <EdgeButton id={c.card.id} edges={edges} />
      <button
        className="ln-bar"
        type="button"
        data-tip="card"
        aria-label={text}
        // Set to true on the selected card's bar (Body), outside this memoised body.
        aria-pressed={false}
        data-cat={c.card.state_category}
        style={
          {
            left: `${X(p, c.from) + 1}px`,
            width: `${Math.max(14, X(p, c.to) - X(p, c.from) - 2)}px`,
            '--rm-pct': `${(c.d.pct * 100).toFixed(1)}%`,
          } as CSSProperties
        }
        onClick={select}
        onDoubleClick={open}
      >
        <span className="rm-fill" />
        <span className="rm-marks">
          {c.d.blocked > 0 && (
            <span className="rm-mark">
              <BlockedMark />
              {String(c.d.blocked)}
            </span>
          )}
          {depMark(waits, 'needs')}
          {depMark(holds, 'blocks')}
          <span className="rm-pct">{pctOf(c)}</span>
        </span>
      </button>
    </div>
  );
}

function LabelCell({ c, p }: { c: LaneCard; p: Paint }) {
  const outside = [...c.waitsOn, ...c.blocks];
  const names = c.alsoIn.join(', ');
  const lines = [
    ...c.waitsOn.map((id) => `Waits on #${id}, outside the selected teams`),
    ...c.blocks.map((id) => `Holds up #${id}, outside the selected teams`),
  ];
  const first = outside[0];
  return (
    <div className="ln-labelcell">
      <button
        className="rm-title"
        type="button"
        title={c.card.title}
        onClick={() => p.actions.select(c.card.id)}
        onDoubleClick={() => p.actions.openItem(c.card.id)}
      >
        {c.card.title}
      </button>
      {c.alsoIn.length > 0 && (
        <span className="ln-also" title={`Also in ${names}`} aria-label={`Also in ${names}`}>
          {c.alsoIn.map((team) => {
            const lane = p.data.lanes.find((x) => x.team === team);
            return lane ? <i key={team} className={`ln-dot ${laneClass(lane)}`} /> : null;
          })}
          {`also in ${c.alsoIn.length}`}
        </span>
      )}
      {first !== undefined && (
        <button
          className="ln-outside"
          type="button"
          title={`${lines.join('\n')}\nSelect to open #${first}.`}
          aria-label={`${lines.join('; ')}. Open #${first}`}
          onClick={() => p.actions.openItem(first)}
        >
          {`↗ ${outside.length}`}
        </button>
      )}
      {p.wave(c.card.id)}
    </div>
  );
}

// Populates sv imperatively; React must keep the <svg> empty so reconciliation does not clash.
function arrows(
  sv: SVGSVGElement,
  over: SVGSVGElement,
  host: HTMLElement,
  p: Paint,
  rows: Map<number, HTMLElement>,
): void {
  sv.replaceChildren();
  for (const e of [sv, over]) {
    e.setAttribute('width', '0');
    e.setAttribute('height', '0');
  }
  const base = host.getBoundingClientRect();
  sv.setAttribute('width', String(host.scrollWidth));
  sv.setAttribute('height', String(host.scrollHeight));
  // Marker ids must be unique across the page so url(#...) does not resolve to another SVG's marker.
  const ids = { ok: uid('ln-ah-ok'), clash: uid('ln-ah-clash') };
  sv.append(svg('defs', {}, ...(['ok', 'clash'] as const).map((k) => arrowMarker(ids[k], `ln-ah-${k}`))));
  // Every bar measured first, then the paths added: no layout between two measures.
  const measured = p.data.links.flatMap((l) => {
    const a = rows.get(l.pred.card.id)?.querySelector('.ln-bar');
    const b = rows.get(l.succ.card.id)?.querySelector('.ln-bar');
    return a && b ? [{ l, ra: a.getBoundingClientRect(), rb: b.getBoundingClientRect() }] : [];
  });
  const lines = svg('g');
  sv.append(lines);
  for (const { l, ra, rb } of measured) {
    const x1 = ra.right - base.left;
    const y1 = ra.top + ra.height / 2 - base.top;
    const x2 = rb.left - base.left;
    const y2 = rb.top + rb.height / 2 - base.top;
    const k = l.clash ? 'clash' : 'ok';
    const path = svg('path', {
      d: cubicPath(x1, y1, x2, y2),
      class: `ln-arrow ln-arrow-${k}${l.open ? '' : ' is-satisfied'}`,
      'marker-end': `url(#${ids[k]})`,
    });
    path.append(
      svg(
        'title',
        {},
        `${laneName(l.pred.lane)}: ${l.pred.card.title} -> ${laneName(l.succ.lane)}: ${l.succ.card.title}${l.conflict ? ` (${CONFLICT_NOTE[l.conflict]})` : ''}`,
      ),
    );
    lines.append(path);
  }
  linesOverHeadings(host, lines, over);
}

const cardsOf = (list: readonly LaneCard[]): WorkItem[] => list.map((c) => c.card);
const laneShare = (work: readonly GroupWork[]): Share =>
  shareOf(
    work.flatMap((g) => g.work),
    work.flatMap((g) => g.counted),
  );

function laneRows(p: Paint) {
  const split = (list: readonly LaneCard[]): Map<Lane, LaneCard[]> => {
    const by = new Map<Lane, LaneCard[]>(p.lanes.map((l) => [l, []]));
    for (const c of [...list].sort(byStart)) by.get(c.lane)?.push(c);
    return by;
  };
  const allBy = split(p.matching);
  return [...split(p.cards)].map(([lane, cards]) => {
    const all = allBy.get(lane) ?? cards;
    const allGroups = p.data.groups ? new Map(laneGroups(all, p.data.groups).map((a) => [a.item, a.cards])) : null;
    const ids = new Set(all.map((c) => c.card.id));
    const work = p.data.workOf((id) => ids.has(id));
    const progressOf = (of: readonly LaneCard[], listed: readonly LaneCard[], share: Share): Progress =>
      groupProgress(cardsOf(of), cardsOf(listed), share);
    return {
      lane,
      cards,
      progress: progressOf(all, cards, laneShare(work)),
      groups:
        p.data.groups &&
        laneGroups(cards, p.data.groups).map((g) => ({
          ...g,
          progress: progressOf(allGroups?.get(g.item) ?? g.cards, g.cards, groupShare(work[g.cards[0]?.group ?? -1])),
        })),
    };
  });
}

function Body({
  p,
  edges,
  collapsed,
  onFold,
  selected,
}: {
  p: Paint;
  edges: Edges;
  collapsed: ReadonlySet<GroupKey>;
  onFold: (key: GroupKey, head: HTMLElement) => void;
  selected: number | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const overRef = useRef<SVGSVGElement>(null);
  const spans = useRef(new Map<string, HTMLElement>());
  const [narrow, setNarrow] = useState<Narrow>({ p: null, keys: new Set() });
  useLayoutEffect(() => {
    // Measure full sprint date ranges before paint; shorten any that overflow to their start date.
    const keys = new Set([...spans.current].filter(([, e]) => e.scrollWidth > e.clientWidth).map(([k]) => k));
    setNarrow({ p, keys });
  }, [p]);
  // The measurement and arrow effects stay separate: folding a group moves rows, and a combined
  // effect would re-measure the already shortened labels, find they fit, and restore the clipped text.
  useLayoutEffect(() => {
    const body = ref.current;
    const sv = svgRef.current;
    const over = overRef.current;
    if (!body || !sv || !over) return;
    const rows = new Map<number, HTMLElement>();
    for (const r of body.querySelectorAll<HTMLElement>('.ln-card[data-id]')) rows.set(Number(r.dataset['id']), r);
    const frame = requestAnimationFrame(() => arrows(sv, over, body, p, rows));
    return () => {
      cancelAnimationFrame(frame);
      sv.replaceChildren();
      over.replaceChildren();
    };
  }, [p, collapsed]);
  // The selected card's bar is pressed; the bodies are kept across selections, so set here.
  useLayoutEffect(() => {
    for (const b of ref.current?.querySelectorAll<HTMLElement>('.ln-card[data-id] .ln-bar') ?? [])
      b.setAttribute('aria-pressed', String(b.closest<HTMLElement>('.ln-card')?.dataset['id'] === String(selected)));
  });
  const heads = useMemo(
    () => new Map(p.data.lanes.map((l) => [l.index, <SprintCells p={p} l={l} narrow={narrow} spans={spans} />])),
    [p, narrow],
  );
  const bands = useMemo(() => new Map(p.data.lanes.map((l) => [l.index, <Bands key={l.index} p={p} l={l} />])), [p]);
  const bodies = useMemo(
    () =>
      new Map(
        p.cards.map((c) => [
          c.card.id,
          <>
            <LabelCell c={c} p={p} />
            <CardBar c={c} p={p} edges={edges} />
          </>,
        ]),
      ),
    [p, edges],
  );
  const rows = useMemo(() => laneRows(p), [p]);
  return (
    <div className="ln-body" ref={ref}>
      <div className="ln-row ln-stickyhead">
        <div className="ln-labelcell ln-headlabel">Team / card</div>
        <TopAxis p={p} />
      </div>
      {rows.map(({ lane: l, cards: mine, progress, groups }) => {
        if (!mine.length && l.other) return null;
        const rowsOf = (cards: readonly LaneCard[]) =>
          cards.map((c) => (
            <div
              key={c.card.id}
              className={`ln-row ln-card${selected === c.card.id ? ' ln-sel' : ''}`}
              data-id={String(c.card.id)}
            >
              {bodies.get(c.card.id)}
            </div>
          ));
        return (
          <section key={l.index} className={`ln-lane ${laneClass(l)}`} aria-label={laneName(l)}>
            <div className="ln-row ln-lanehead" style={{ '--ln-lines': sprintRows(l.sprints).count } as CSSProperties}>
              <div className="ln-labelcell ln-lanetitle">
                <span className="ln-swatch" />
                <b title={laneName(l)}>{laneName(l)}</b>
                <span className="ln-sub" title={progress.title}>
                  {progress.text}
                </span>
              </div>
              {l.other ? <div className="ln-track ln-sub ln-othernote">{NOT_IN_TEAM}</div> : heads.get(l.index)}
            </div>
            <div className="ln-rows">
              {bands.get(l.index)}
              {groups
                ? groups.map((g) => {
                    const folded = collapsed.has(groupKey(g.item));
                    return (
                      <div key={g.item?.id ?? 'u'} role="group" aria-label={g.item?.title ?? 'Ungrouped'}>
                        <GroupHead
                          item={g.item}
                          progress={g.progress}
                          folded={folded}
                          onFold={onFold}
                          actions={p.actions}
                        />
                        {!folded && rowsOf(g.cards)}
                      </div>
                    );
                  })
                : rowsOf(mine)}
            </div>
          </section>
        );
      })}
      {showsToday(p) && (
        <div
          className="ln-today"
          title={`As of ${fmtDay(p.data.now, p.data.now)}`}
          style={{ left: `${p.label + X(p, p.data.now)}px` }}
        />
      )}
      <svg className="ln-arrows" aria-hidden="true" ref={svgRef} />
      <svg className="ln-arrows ln-arrows-over" aria-hidden="true" ref={overRef} />
    </div>
  );
}
