import type { Snapshot } from '../../api/generated/Snapshot';
import type { ConflictKind } from '../../domain/roadmapConflicts';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import '../../styles/lanes.css';
import { DAY } from '../../domain/sprints';
import { s as svg } from '../shared/chart/svg';
import { Empty, noCardsState } from '../shared/emptyState';
import { Frozen, Imperative, mountContent, useViewHandle, type ViewHandle } from '../shared/preact';
import { shortDate, shortRange, plural } from '../shared/format';
import { arrowMarker } from '../shared/graph';
import { cubicPath } from '../shared/helpers';
import { BlockedMark } from './marks';
import {
  buildLanes,
  type Lane,
  type LaneCard,
  type LaneExtra,
  type LaneLink,
  type LaneSprint,
  type LanesModel,
} from './lanes';

/** The lanes of the Roadmap and what they need besides the view context. */
export interface LanesInput {
  snapshot: Snapshot;
  /** The active project's team is empty: an "Other" lane holds what no selected team does. */
  wholeProject: boolean;
}

const fmtRange = (a: number, b: number): string =>
  shortRange(new Date(a).toISOString(), new Date(b - DAY).toISOString());

const laneName = (l: Lane): string => (l.other ? 'Other' : l.team);

/** The Roadmap's conflict kinds (`findConflicts`), worded for a cross-lane dependency. */
const CONFLICT_NOTE: Record<ConflictKind, string> = {
  unplanned: 'no sprint yet',
  same: "starts in the predecessor's last sprint",
  before: 'starts before the predecessor ends',
};

/**
 * The Roadmap as stacked team lanes (#153): one lane per selected team, each with its own sprint
 * columns, on a shared month axis; one bar per card in its owning lane, with an "also in" mark;
 * arrows for dependencies between lanes, red on a planning conflict (the Roadmap's rules, #151); a mark for dependencies on items outside the selected teams.
 */
export function renderLanes(
  container: HTMLElement,
  ctx: ViewContext,
  actions: ViewActions,
  input: LanesInput,
): ContentView {
  return mountContent(container, (handle) => <Lanes ctx={ctx} actions={actions} input={input} handle={handle} />);
}

function Lanes({
  ctx,
  actions,
  input,
  handle,
}: {
  ctx: ViewContext;
  actions: ViewActions;
  input: LanesInput;
  handle: ViewHandle;
}) {
  const data = useMemo(
    () => buildLanes(input.snapshot, ctx.model, ctx.profile, ctx.asOf, input.wholeProject),
    [ctx, input],
  );
  if (data.cards.length === 0)
    return (
      <Imperative class="rm-root ln-root" deps={[ctx]} build={(host) => host.append(noCardsState(ctx, actions))} />
    );
  const axis = data.axis;
  if (!axis)
    return (
      <div class="rm-root ln-root">
        <Empty text="No sprint has dates, so there is no timeline. Set start and finish dates on the iterations." />
      </div>
    );
  return <LanesBoard data={data} axis={axis} actions={actions} handle={handle} />;
}

function LanesBoard({
  data,
  axis,
  actions,
  handle,
}: {
  data: LanesModel;
  axis: { start: number; end: number };
  actions: ViewActions;
  handle: ViewHandle;
}) {
  const { visible, sel } = useViewHandle(handle);
  const [showDone, setShowDone] = useState(false);
  const [off, setOff] = useState<ReadonlySet<number>>(() => new Set());
  /** The scroll area's width: 0 until measured. */
  const [width, setWidth] = useState(0);
  const scrollRef = useRef<HTMLDivElement>(null);

  const p = useMemo((): Paint | null => {
    if (width === 0) return null;
    const last = data.extras[data.extras.length - 1];
    const span = last ? { start: axis.start, end: last.end } : axis;
    const label = width < 1100 ? 200 : 260;
    const days = (span.end - span.start) / DAY;
    const ppd = Math.max(4, (width - label - 4) / days);
    const cards = data.cards.filter((c) => !off.has(c.lane.index) && visible(c.card.id) && (showDone || c.open));
    return { data, axis: span, ppd, label, w: Math.round(days * ppd), cards, actions, links: linkIndex(data) };
  }, [data, axis, actions, width, visible, off, showDone]);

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

  useLayoutEffect(() => {
    if (sel.id === null) return;
    scrollRef.current?.querySelector(`.ln-card[data-id="${sel.id}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [sel]);

  const toggleLane = (index: number, on: boolean): void =>
    setOff((prev) => {
      const next = new Set(prev);
      if (on) next.delete(index);
      else next.add(index);
      return next;
    });

  return (
    <div class="rm-root ln-root">
      <div class="rm-toolbar ln-toolbar">
        <span class="ln-sub">Lanes</span>
        {data.lanes.map((l) => {
          const cadence = cadenceOf(l.sprints);
          return (
            <label
              key={l.index}
              class={`ln-chip ${laneClass(l)}`}
              title={l.other ? 'Items no selected team holds' : l.team}
            >
              <input
                type="checkbox"
                checked={!off.has(l.index)}
                onChange={(e) => toggleLane(l.index, e.currentTarget.checked)}
              />
              <span class="ln-swatch" />
              {laneName(l)}
              {cadence ? <span class="ln-sub">{cadence}</span> : null}
            </label>
          );
        })}
        <label class="rm-check">
          <input type="checkbox" checked={showDone} onChange={(e) => setShowDone(e.currentTarget.checked)} />
          {' Show done'}
        </label>
        <span class="rm-count">{p ? `${p.cards.length} of ${data.cards.length}` : null}</span>
      </div>
      <div
        class="rm-scroll ln-scroll"
        tabIndex={0}
        aria-label="Roadmap, team lanes"
        ref={scrollRef}
        style={p ? { '--ln-label': `${p.label}px`, '--ln-w': `${p.w}px` } : undefined}
      >
        {p && <Body p={p} selected={sel.id} />}
      </div>
    </div>
  );
}

/** "2-week sprints" when every dated sprint of the lane has the same length in whole weeks. */
function cadenceOf(sprints: readonly LaneSprint[]): string {
  const weeks = new Set(sprints.map((s) => Math.round((s.end - s.start) / (7 * DAY))));
  const [w] = [...weeks];
  return weeks.size === 1 && w !== undefined && w > 0 ? `${w}-week sprints` : '';
}

/** Each lane takes one of six colours, by position; "Other" is neutral. */
function laneClass(l: Lane): string {
  return l.other ? 'ln-other' : `ln-t${l.index % 6}`;
}

interface Paint {
  data: LanesModel;
  axis: { start: number; end: number };
  ppd: number;
  label: number;
  w: number;
  cards: LaneCard[];
  actions: ViewActions;
  /** Each card's links, both ways. */
  links: Map<LaneCard, { waits: LaneLink[]; holds: LaneLink[] }>;
}

const X = (p: Paint, t: number): number => Math.round(((t - p.axis.start) / DAY) * p.ppd);

/** Month ticks along the shared date axis. */
function MonthAxis({ p }: { p: Paint }) {
  const ticks: Array<{ t: number; text: string }> = [];
  const d = new Date(p.axis.start);
  d.setDate(1);
  d.setHours(0, 0, 0, 0);
  for (; d.getTime() < (p.data.axis?.end ?? p.axis.end); d.setMonth(d.getMonth() + 1)) {
    ticks.push({
      t: d.getTime(),
      text: d.toLocaleDateString(undefined, { month: 'short', year: d.getMonth() === 0 ? 'numeric' : undefined }),
    });
  }
  return (
    <div class="ln-track">
      {ticks.map(({ t, text }) => (
        <span key={t} class="ln-month" style={{ left: `${Math.max(0, X(p, t))}px` }}>
          {text}
        </span>
      ))}
    </div>
  );
}

/** Left and width of a span of time, in px of the track. */
const box = (p: Paint, start: number, end: number): { left: string; width: string } => ({
  left: `${X(p, start)}px`,
  width: `${X(p, end) - X(p, start)}px`,
});

/** The sprint headers whose dates do not fit (`lane:start`), measured for one paint. */
type Narrow = { p: Paint | null; keys: ReadonlySet<string> };

function SprintCells({ p, l, narrow, spans }: { p: Paint; l: Lane; narrow: Narrow; spans: Map<string, HTMLElement> }) {
  return (
    <div class="ln-track ln-sprints">
      {l.sprints.map((s) => {
        const cur = p.data.now >= s.start && p.data.now < s.end;
        return (
          <div
            key={s.start}
            class={`ln-sprint${cur ? ' ln-cur' : ''}`}
            style={box(p, s.start, s.end)}
            title={`${l.team}: ${s.name}, ${fmtRange(s.start, s.end)}`}
          >
            <b>{s.name}</b>
            {/* In full, then (measured for this paint) the first day only if too narrow. */}
            <span
              ref={(e) => {
                if (e) spans.set(`${l.index}:${s.start}`, e);
                else spans.delete(`${l.index}:${s.start}`);
              }}
              data-from={shortDate(new Date(s.start).toISOString())}
            >
              {narrow.p === p && narrow.keys.has(`${l.index}:${s.start}`)
                ? shortDate(new Date(s.start).toISOString())
                : fmtRange(s.start, s.end)}
            </span>
          </div>
        );
      })}
      {p.data.extras.map((x) => (
        <ExtraCell key={`x${x.start}`} p={p} x={x} />
      ))}
    </div>
  );
}

/** The header of a Later or Unplanned column, after the lane's sprints. */
function ExtraCell({ p, x }: { p: Paint; x: LaneExtra }) {
  return (
    <div class="ln-sprint ln-extra" style={box(p, x.start, x.end)} title={x.name}>
      <b>{x.name}</b>
    </div>
  );
}

/** Faint sprint boundaries of a lane (and its current sprint's tint) behind its rows. */
function Bands({ p, l }: { p: Paint; l: Lane }) {
  return (
    <div class="ln-bands">
      {l.sprints.map((s) => (
        <i
          key={s.start}
          class={p.data.now >= s.start && p.data.now < s.end ? 'ln-curband' : ''}
          style={box(p, s.start, s.end)}
        />
      ))}
      {p.data.extras.map((x) => (
        <i key={`x${x.start}`} class="ln-extraband" style={box(p, x.start, x.end)} />
      ))}
    </div>
  );
}

const NO_LINKS = { waits: [] as LaneLink[], holds: [] as LaneLink[] };

/** Each card's links: those it waits on and those it holds up. */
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
    of(l.succ).waits.push(l);
    of(l.pred).holds.push(l);
  }
  return out;
}

function linksOf(p: Paint, c: LaneCard): { waits: LaneLink[]; holds: LaneLink[] } {
  return p.links.get(c) ?? NO_LINKS;
}

function CardBar({ c, p }: { c: LaneCard; p: Paint }) {
  const select = (): void => p.actions.select(c.card.id);
  if (c.from === null || c.to === null) {
    const col = p.data.extras.find((x) => x.path === null);
    return (
      <div class="ln-track ln-cardtrack">
        <button
          class="rm-hatch ln-hatch"
          type="button"
          aria-label={`${c.card.title}: unplanned`}
          style={
            col
              ? { right: 'auto', left: `${X(p, col.start) + 1}px`, width: `${X(p, col.end) - X(p, col.start) - 2}px` }
              : undefined
          }
          onClick={select}
        >
          unplanned
        </button>
      </div>
    );
  }
  const pct = `${Math.round(c.d.pct * 100)}%`;
  const text = `${c.card.title} (#${c.card.id}), ${laneName(c.lane)}, ${c.card.state}, ${pct} done`;
  const { waits, holds } = linksOf(p, c);
  const depMark = (list: LaneLink[], word: 'needs' | 'blocks') => {
    if (!list.length) return null;
    const clash = list.some((l) => l.clash);
    const other = (l: LaneLink): LaneCard => (word === 'needs' ? l.pred : l.succ);
    const title = list
      .map(
        (l) =>
          `${word === 'needs' ? 'Waits on' : 'Holds up'} ${laneName(other(l).lane)}: ${other(l).card.title}${l.conflict ? ` (${CONFLICT_NOTE[l.conflict]})` : ''}`,
      )
      .join('\n');
    return <span class={`rm-mark ln-dep${clash ? ' ln-clash' : ''}`} title={title}>{`${word} ${list.length}`}</span>;
  };
  return (
    <div class="ln-track ln-cardtrack">
      <button
        class="ln-bar"
        type="button"
        title={text}
        aria-label={text}
        data-cat={c.card.state_category}
        style={{
          left: `${X(p, c.from) + 1}px`,
          width: `${Math.max(14, X(p, c.to) - X(p, c.from) - 2)}px`,
          '--rm-pct': `${(c.d.pct * 100).toFixed(1)}%`,
        }}
        onClick={select}
      >
        <span class="rm-fill" />
        <span class="rm-marks">
          {c.d.blocked > 0 && (
            <span class="rm-mark">
              <BlockedMark />
              {String(c.d.blocked)}
            </span>
          )}
          {depMark(waits, 'needs')}
          {depMark(holds, 'blocks')}
          <span class="rm-pct">{pct}</span>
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
    <div class="ln-labelcell">
      <button class="rm-title" type="button" title={c.card.title} onClick={() => p.actions.select(c.card.id)}>
        {c.card.title}
      </button>
      {c.alsoIn.length > 0 && (
        <span class="ln-also" title={`Also in ${names}`} aria-label={`also in ${names}`}>
          {c.alsoIn.map((team) => {
            const lane = p.data.lanes.find((x) => x.team === team);
            return lane ? <i key={team} class={`ln-dot ${laneClass(lane)}`} /> : null;
          })}
          {`also in ${c.alsoIn.length}`}
        </span>
      )}
      {first !== undefined && (
        <button
          class="ln-outside"
          type="button"
          title={`${lines.join('\n')}\nClick to open #${first}.`}
          aria-label={`${lines.join('; ')}. Open #${first}`}
          onClick={() => p.actions.openItem(first)}
        >
          {`↗ ${outside.length}`}
        </button>
      )}
    </div>
  );
}

/** Draws the links into `sv`, an empty `<svg>` that Preact renders and never fills. */
function arrows(sv: SVGSVGElement, host: HTMLElement, p: Paint, rows: Map<number, HTMLElement>): void {
  sv.replaceChildren();
  sv.setAttribute('width', '0');
  sv.setAttribute('height', '0');
  const base = host.getBoundingClientRect();
  sv.setAttribute('width', String(host.scrollWidth));
  sv.setAttribute('height', String(host.scrollHeight));
  sv.append(svg('defs', {}, ...(['ok', 'clash'] as const).map((k) => arrowMarker(`ln-ah-${k}`, `ln-ah-${k}`))));
  for (const l of p.data.links) {
    const a = rows.get(l.pred.card.id)?.querySelector('.ln-bar');
    const b = rows.get(l.succ.card.id)?.querySelector('.ln-bar');
    if (!a || !b) continue;
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    const x1 = ra.right - base.left;
    const y1 = ra.top + ra.height / 2 - base.top;
    const x2 = rb.left - base.left;
    const y2 = rb.top + rb.height / 2 - base.top;
    const k = l.clash ? 'clash' : 'ok';
    const path = svg('path', {
      d: cubicPath(x1, y1, x2, y2),
      class: `ln-arrow ln-arrow-${k}`,
      'marker-end': `url(#ln-ah-${k})`,
    });
    path.append(
      svg(
        'title',
        {},
        `${laneName(l.pred.lane)}: ${l.pred.card.title} -> ${laneName(l.succ.lane)}: ${l.succ.card.title}${l.conflict ? ` (${CONFLICT_NOTE[l.conflict]})` : ''}`,
      ),
    );
    sv.append(path);
  }
}

/** One lane per team, stacked, on the shared axis. The arrows are drawn by hand once the bars are laid out. */
function Body({ p, selected }: { p: Paint; selected: number | null }) {
  const ref = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const spans = useRef(new Map<string, HTMLElement>()).current;
  const [narrow, setNarrow] = useState<Narrow>({ p: null, keys: new Set() });
  useLayoutEffect(() => {
    const body = ref.current;
    const sv = svgRef.current;
    if (!body || !sv) return;
    // A sprint too narrow for its dates shows its first day; the cell's title has both. Measured
    // with the dates in full (this paint is not measured yet), drawn again before it shows.
    const keys = new Set<string>();
    for (const [k, e] of spans) if (e.scrollWidth > e.clientWidth) keys.add(k);
    setNarrow({ p, keys });
    const rows = new Map<number, HTMLElement>();
    for (const r of body.querySelectorAll<HTMLElement>('.ln-card[data-id]')) rows.set(Number(r.dataset['id']), r);
    const frame = requestAnimationFrame(() => arrows(sv, body, p, rows));
    return () => {
      cancelAnimationFrame(frame);
      sv.replaceChildren();
    };
  }, [p]);
  // The lanes' headers and the cards' bodies, kept across selections: a selection only marks a row.
  const heads = useMemo(
    () =>
      new Map(
        p.data.lanes.map((l) => [
          l.index,
          <Frozen>
            <SprintCells p={p} l={l} narrow={narrow} spans={spans} />
          </Frozen>,
        ]),
      ),
    [p, narrow],
  );
  const bands = useMemo(
    () =>
      new Map(
        p.data.lanes.map((l) => [
          l.index,
          <Frozen>
            <Bands p={p} l={l} />
          </Frozen>,
        ]),
      ),
    [p],
  );
  const bodies = useMemo(
    () =>
      new Map(
        p.cards.map((c) => [
          c.card.id,
          <Frozen>
            <LabelCell c={c} p={p} />
            <CardBar c={c} p={p} />
          </Frozen>,
        ]),
      ),
    [p],
  );
  return (
    <div class="ln-body" ref={ref}>
      <div class="ln-row ln-stickyhead">
        <div class="ln-labelcell ln-headlabel">Team / card</div>
        <MonthAxis p={p} />
      </div>
      {p.data.lanes.map((l) => {
        const mine = p.cards.filter((c) => c.lane === l).sort((a, b) => (a.from ?? Infinity) - (b.from ?? Infinity));
        if (!mine.length && l.other) return null;
        const pts = mine.reduce((n, c) => n + c.d.points, 0);
        const done = mine.reduce((n, c) => n + c.d.donePoints, 0);
        const cnt = mine.reduce((n, c) => n + c.d.count, 0);
        const dn = mine.reduce((n, c) => n + c.d.done, 0);
        const pct = pts > 0 ? done / pts : cnt > 0 ? dn / cnt : 0;
        return (
          <section key={l.index} class={`ln-lane ${laneClass(l)}`} aria-label={laneName(l)}>
            <div class="ln-row ln-lanehead">
              <div class="ln-labelcell ln-lanetitle">
                <span class="ln-swatch" />
                <b title={laneName(l)}>{laneName(l)}</b>
                <span class="ln-sub">{`${plural(mine.length, 'card')} · ${Math.round(pct * 100)}%`}</span>
              </div>
              {l.other ? <div class="ln-track ln-sub ln-othernote">Not in a selected team</div> : heads.get(l.index)}
            </div>
            <div class="ln-rows">
              {bands.get(l.index)}
              {mine.map((c) => (
                <div
                  key={c.card.id}
                  class={`ln-row ln-card${selected === c.card.id ? ' ln-sel' : ''}`}
                  data-id={String(c.card.id)}
                >
                  {bodies.get(c.card.id)}
                </div>
              ))}
            </div>
          </section>
        );
      })}
      <div
        class="ln-today"
        title={`As of ${shortDate(new Date(p.data.now).toISOString())}`}
        style={{ left: `${p.label + X(p, p.data.now)}px` }}
      />
      <svg class="ln-arrows" aria-hidden="true" ref={svgRef} />
    </div>
  );
}
