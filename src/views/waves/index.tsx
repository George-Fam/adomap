import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { WorkItem } from '../../api/generated/WorkItem';
import { isDone } from '../../domain/workspace';
import { loadWavePrefs, saveWavePrefs, type WavePrefs } from '../../state/mapPrefs';
import '../../styles/waves.css';
import type { ContentView, ViewActions, ViewContext } from '../contract';
import { arrowPath, dependencyChain, stateClasses } from '../shared/helpers';
import { uid } from '../shared/dom';
import { plural } from '../shared/format';
import { SVG_NS, arrowMarker, highlightChain, type Arrow } from '../shared/graph';
import { dragToPan } from '../shared/pan';
import { Frozen, mountContent, useViewHandle, type ViewHandle } from '../shared/preact';
import { CARD_H, CARD_W, layoutWaves, linkedIds } from './layout';
import { scheduleWaves } from './schedule';
import { emptyState, noCardsState, NoMatch } from '../shared/emptyState';
import { clampScale, fitScale, scrollAfterZoom } from './viewport';

const DRAG_THRESHOLD = 3;
/** Card font size at scale 1, in px. Card sizes in waves.css are in em of this. */
const BASE_FONT = 13;

/** Settings kept while the app runs, so a data refresh does not reset them. Null: default. */
let showUnlinkedPref: boolean | null = null;
let showDonePref = false;
let allArrowsPref = false;
let scalePref = 1;

const px = (n: number): string => `${Math.round(n * 100) / 100}px`;

const CAP_TITLE =
  'Most open work per wave, e.g. the number of people or parallel agents. Unlimited: every card at its earliest wave.\n' +
  'When more cards are ready than fit, they go by longest chain of open successors, then priority, then rank, then id; ' +
  'the rest wait for the next wave and are marked "deferred by wave limit".\n' +
  'Done and removed cards, and hidden unlinked cards, take no capacity.\n' +
  'Points: a card without points counts as the average points of the open cards that have them (1 if none has). ' +
  'A card larger than the limit still gets a wave of its own.';

function message(container: HTMLElement, ...nodes: HTMLElement[]): ContentView {
  container.replaceChildren(...nodes);
  return { setFilter: () => undefined, setSelected: () => undefined, destroy: () => undefined };
}

/**
 * Cards laid out in dependency waves: columns are waves (everything a card depends on is in an
 * earlier column), rows are the groups. The board scrolls natively; zoom lays it out again at the
 * new scale (no bitmap scaling, so text stays sharp).
 */
export function renderWaves(container: HTMLElement, ctx: ViewContext, actions: ViewActions): ContentView {
  const { model } = ctx;
  const { waves } = model;
  const total = model.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  if (total === 0) return message(container, noCardsState(ctx, actions));
  if (waves === null) {
    return message(
      container,
      emptyState(
        'No dependencies between the cards shown, so there are no waves. Check the link types in Profile → Dependency types.',
      ),
    );
  }
  return mountContent(container, (handle) => <Waves ctx={ctx} actions={actions} waves={waves} handle={handle} />);
}

function Waves({
  ctx,
  actions,
  waves,
  handle,
}: {
  ctx: ViewContext;
  actions: ViewActions;
  waves: Map<number, number>;
  handle: ViewHandle;
}) {
  const { model, profile } = ctx;
  const fixed = useMemo(() => {
    const lanesIn = model.groups.map((g) => ({ key: g.item?.id ?? null, item: g.item, cards: g.cells.flat() }));
    const allCards = lanesIn.flatMap((l) => l.cards);
    return {
      lanesIn,
      allCards,
      linked: linkedIds(model.edges),
      cycleIds: new Set(model.cycles.flat()),
      doneIds: new Set(allCards.filter(isDone).map((c) => c.id)),
      itemsById: new Map(allCards.map((c) => [c.id, c])),
    };
  }, [ctx]);
  const { lanesIn, allCards, linked, cycleIds, doneIds, itemsById } = fixed;
  const edges = model.edges;
  const total = allCards.length;

  const { visible, sel } = useViewHandle(handle);
  const [showUnlinked, setShowUnlinked] = useState(() => showUnlinkedPref ?? edges.length === 0);
  const [showDone, setShowDone] = useState(showDonePref);
  const [allArrows, setAllArrows] = useState(allArrowsPref);
  const [scale, setScale] = useState(scalePref);
  const [wavePrefs, setWavePrefs] = useState<WavePrefs>(loadWavePrefs);
  /** The board's inner width, for the spare width the columns share. 0 until measured. */
  const [boardW, setBoardW] = useState(0);

  const viewRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  /** The arrows and cards drawn by hand, set up once the cards are in the document. */
  const gfx = useRef<{ paths: Arrow[]; cardEls: Map<number, HTMLElement>; tipId: string; tipOnId: string } | null>(
    null,
  );
  const hovered = useRef<number | null>(null);
  /** The latest scale and layout, for the wheel and key handlers. */
  const latest = useRef({ scale, layout: null as ReturnType<typeof layoutWaves> | null, selected: sel.id });
  /** Each card's last position: a hidden card keeps it, so hiding and showing touch only `hidden`. */
  const lastPos = useRef(new Map<number, Record<string, string>>()).current;
  /** The scroll position to set once a zoom is drawn. */
  const pendingScroll = useRef<{ left: number; top: number } | null>(null);

  const sched = useMemo(
    () =>
      scheduleWaves({
        waves,
        edges,
        items: itemsById,
        isDone,
        // Hidden unlinked cards are out of the plan: they take no capacity.
        counts: (id) => showUnlinked || linked.has(id),
        cap: { unit: wavePrefs.capUnit, limit: wavePrefs.capLimit },
      }),
    [fixed, showUnlinked, wavePrefs],
  );
  const l = useMemo(
    () =>
      layoutWaves({
        lanes: lanesIn,
        waves: sched.waves,
        edges,
        visible: (id) => visible(id) && (showDone || !doneIds.has(id)),
        showUnlinked,
      }),
    [sched, visible, showDone],
  );
  latest.current = { scale, layout: l, selected: sel.id };

  const capParts: string[] = [];
  if (sched.deferred.size > 0) capParts.push(`${sched.deferred.size} deferred by the wave limit`);
  if (sched.unestimated > 0 && sched.unestimatedCost !== null) {
    const pts = Math.round(sched.unestimatedCost * 10) / 10;
    capParts.push(`${plural(sched.unestimated, 'open card')} without points counted as ${pts} pt each`);
  }
  const nWaves = l.columns.filter((c) => c.wave !== null).length;
  const onCycle = cycleIds.size;
  const behind = allCards.filter((c) => !waves.has(c.id) && !cycleIds.has(c.id)).length;

  // Positions and sizes at the current scale. All in real pixels: nothing is bitmap-scaled.
  // When the waves fit, the columns share the spare width (cards keep their size).
  const s = scale;
  const nCols = l.columns.length;
  const extra = nCols > 0 ? Math.max(0, (boardW - l.width * s) / nCols) : 0;
  const totalW = l.width * s + extra * nCols;
  const colAt = (x: number): number => {
    let k = 0;
    l.columns.forEach((c, i) => {
      if (x >= c.x) k = i;
    });
    return k;
  };
  const boxes = new Map(l.lanes.map((b) => [b.lane, b]));

  const waveText = (id: number): string => {
    if (cycleIds.has(id)) return 'on a dependency cycle';
    const w = sched.waves.get(id);
    return w === undefined ? 'after a dependency cycle' : `wave ${w + 1}`;
  };
  const cardTitle = (it: WorkItem): string => {
    const more = [it.state, waveText(it.id)];
    if (!isDone(it) && ctx.ready.has(it.id)) more.push('ready to start');
    const from = sched.deferred.get(it.id);
    if (from !== undefined) more.push(`ready in wave ${from + 1}, deferred by wave limit`);
    return `#${it.id} ${it.title}\n${more.join(' · ')}`;
  };

  // The cards' classes, titles and bodies, kept until the plan changes: a filter, a selection or a
  // zoom only touches their position, `hidden` and the selected mark.
  const cardParts = useMemo(
    () =>
      new Map(
        allCards.map((it) => {
          const done = isDone(it);
          const ready = !done && ctx.ready.has(it.id);
          const from = sched.deferred.get(it.id);
          const cls = ['wv-card', ...stateClasses(it, profile)];
          if (done) cls.push('is-done');
          if (ready) cls.push('is-ready');
          if (cycleIds.has(it.id)) cls.push('is-cycle');
          else if (!waves.has(it.id)) cls.push('is-behind');
          if (from !== undefined) cls.push('is-deferred');
          const body = (
            <Frozen>
              <span class="wv-card-top">
                <span class="chip wv-chip">{done ? `✓ ${it.state}` : it.state}</span>
                <span class="wv-id">{`#${it.id}`}</span>
                {it.points !== null && <span class="wv-pts">{`${it.points} pt`}</span>}
                <span class="wv-deferred" hidden={from === undefined}>
                  {from === undefined ? null : `⇥ ready W${from + 1}`}
                </span>
              </span>
              <span class="wv-title">{it.title}</span>
            </Frozen>
          );
          return [it.id, { cls: cls.join(' '), title: cardTitle(it), body }];
        }),
      ),
    [fixed, sched],
  );

  function setChain(): void {
    const g = gfx.current;
    const content = contentRef.current;
    if (!g || !content) return;
    const id = hovered.current ?? latest.current.selected;
    const chain = id !== null && g.cardEls.has(id) && linked.has(id) ? dependencyChain(id, edges) : null;
    highlightChain(content, g.cardEls, g.paths, chain, 'on', (path, on) => {
      const marker = `url(#${on ? g.tipOnId : g.tipId})`;
      if (path.getAttribute('marker-end') !== marker) path.setAttribute('marker-end', marker);
    });
  }

  // Scrolling: the strips follow the board. A strip scrolled by the browser (focus on a lane label)
  // moves the board instead.
  function syncStrips(): void {
    const board = boardRef.current;
    const head = headRef.current;
    const label = labelRef.current;
    if (!board || !head || !label) return;
    if (head.scrollLeft !== board.scrollLeft) head.scrollLeft = board.scrollLeft;
    if (label.scrollTop !== board.scrollTop) label.scrollTop = board.scrollTop;
  }

  // Zoom: lay out again at the new scale, keep the anchor point still.
  function zoomTo(next: number, ax: number, ay: number): void {
    const board = boardRef.current;
    const from = latest.current.scale;
    const to = clampScale(next);
    if (!board || to === from) return;
    pendingScroll.current = scrollAfterZoom({ left: board.scrollLeft, top: board.scrollTop }, from, to, ax, ay);
    scalePref = to;
    latest.current.scale = to;
    setScale(to);
  }
  function zoomCentre(f: number): void {
    const board = boardRef.current;
    if (board) zoomTo(latest.current.scale * f, board.clientWidth / 2, board.clientHeight / 2);
  }
  function fit(): void {
    const board = boardRef.current;
    const lay = latest.current.layout;
    if (!board || !lay || board.clientWidth < 1) return;
    const to = fitScale(board.clientWidth, board.clientHeight, lay.width, lay.height);
    scalePref = to;
    if (to === latest.current.scale) {
      board.scrollLeft = 0;
      board.scrollTop = 0;
      return;
    }
    pendingScroll.current = { left: 0, top: 0 };
    latest.current.scale = to;
    setScale(to);
  }

  // The hand-drawn parts: arrows, strips, wheel zoom and drag to pan.
  useLayoutEffect(() => {
    const view = viewRef.current;
    const board = boardRef.current;
    const content = contentRef.current;
    const head = headRef.current;
    const label = labelRef.current;
    const svg = svgRef.current;
    if (!view || !board || !content || !head || !label || !svg) return;
    const tipId = uid('wv-tip');
    const tipOnId = uid('wv-tip-on');
    const defs = document.createElementNS(SVG_NS, 'defs');
    for (const [id, cls] of [
      [tipId, 'wv-tip'],
      [tipOnId, 'wv-tip on'],
    ] as const) {
      defs.append(arrowMarker(id, cls));
    }
    svg.append(defs);
    const paths = edges.map((edge) => {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('class', 'wv-arrow');
      path.setAttribute('marker-end', `url(#${tipId})`);
      svg.append(path);
      return { path, edge };
    });
    const cardEls = new Map<number, HTMLElement>();
    for (const c of content.querySelectorAll<HTMLElement>('.wv-card')) cardEls.set(Number(c.dataset['id']), c);
    gfx.current = { paths, cardEls, tipId, tipOnId };

    board.addEventListener('scroll', syncStrips, { passive: true });
    const onLabel = (): void => {
      if (label.scrollTop !== board.scrollTop) board.scrollTop = label.scrollTop;
    };
    const onHead = (): void => {
      if (head.scrollLeft !== board.scrollLeft) board.scrollLeft = head.scrollLeft;
    };
    label.addEventListener('scroll', onLabel);
    head.addEventListener('scroll', onHead);

    // Wheel zoom is batched per frame.
    let wheel = { factor: 1, ax: 0, ay: 0 };
    let frame = 0;
    const onWheel = (e: WheelEvent): void => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      const r = board.getBoundingClientRect();
      const step = Math.exp(-e.deltaY * (e.deltaMode === 1 ? 0.05 : 0.002));
      wheel = { factor: wheel.factor * step, ax: e.clientX - r.left, ay: e.clientY - r.top };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        const w = wheel;
        wheel = { factor: 1, ax: 0, ay: 0 };
        zoomTo(latest.current.scale * w.factor, w.ax, w.ay);
      });
    };
    view.addEventListener('wheel', onWheel, { passive: false });

    // Drag the background to pan (scrolls the board).
    const stopPan = dragToPan(view, board, {
      activeClass: 'is-dragging',
      ignore: 'button',
      threshold: DRAG_THRESHOLD,
      capture: 'down',
    });

    // The spare width depends on the board: lay the columns out again when it changes.
    setBoardW(board.clientWidth);
    const sizeObs =
      typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(() => setBoardW(board.clientWidth));
    sizeObs?.observe(board);
    return () => {
      sizeObs?.disconnect();
      if (frame) cancelAnimationFrame(frame);
      stopPan();
      view.removeEventListener('wheel', onWheel);
      board.removeEventListener('scroll', syncStrips);
      label.removeEventListener('scroll', onLabel);
      head.removeEventListener('scroll', onHead);
      svg.replaceChildren();
      gfx.current = null;
    };
  }, [fixed]);

  // The arrows at the current layout and scale, then the scroll a zoom asked for.
  useLayoutEffect(() => {
    const g = gfx.current;
    const svg = svgRef.current;
    const board = boardRef.current;
    if (!g || !svg || !board) return;
    svg.setAttribute('width', String(Math.ceil(totalW)));
    svg.setAttribute('height', String(Math.ceil(l.height * s)));
    const box = (p: { x: number; y: number }): { left: number; top: number; width: number; height: number } => ({
      left: p.x * s + colAt(p.x) * extra,
      top: p.y * s,
      width: CARD_W * s,
      height: CARD_H * s,
    });
    for (const { path, edge } of g.paths) {
      const a = l.cards.get(edge[0]);
      const b = l.cards.get(edge[1]);
      path.classList.toggle('gone', !a || !b);
      path.setAttribute('d', a && b ? arrowPath(box(a), box(b)) : '');
    }
    const at = pendingScroll.current;
    if (at) {
      pendingScroll.current = null;
      board.scrollLeft = at.left;
      board.scrollTop = at.top;
    }
    syncStrips();
  }, [l, s, boardW]);

  // A render may rewrite the classes of the board and the cards: put the chain back.
  useLayoutEffect(() => setChain());
  useLayoutEffect(() => {
    const card = sel.id === null ? null : (gfx.current?.cardEls.get(sel.id) ?? null);
    if (card && !card.hidden) card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  // Hover and keyboard focus show a card's chain.
  const idOf = (t: EventTarget | null): number | null => {
    const c = t instanceof Element ? t.closest<HTMLElement>('.wv-card') : null;
    return c ? Number(c.dataset['id']) : null;
  };
  const hover = (id: number | null): void => {
    hovered.current = id;
    setChain();
  };

  const onCap = (unit: string, limit: string): void => {
    const u = unit === 'cards' || unit === 'points' ? unit : 'none';
    const n = Number(limit);
    const next: WavePrefs = { capUnit: u, capLimit: Number.isFinite(n) && n > 0 ? n : wavePrefs.capLimit };
    saveWavePrefs(next);
    setWavePrefs(next);
  };

  const nUnlinked = l.unlinked;
  return (
    <div class="wv">
      <div class="wv-bar">
        <span class="wv-count">{`${l.cards.size} of ${plural(total, 'card')} · ${plural(nWaves, 'wave')} shown`}</span>
        <button
          type="button"
          class=""
          title="Completed and removed cards. Hiding them does not change readiness: a card is ready when no predecessor is open."
          hidden={doneIds.size === 0}
          aria-pressed={showDone}
          onClick={() => {
            showDonePref = !showDone;
            setShowDone(!showDone);
          }}
        >
          {`Done cards: ${showDone ? 'shown' : 'hidden'} (${doneIds.size})`}
        </button>
        <button
          type="button"
          class=""
          title="Cards with no dependency link at all. They can start any time, so they go in wave 1."
          hidden={nUnlinked === 0 || edges.length === 0}
          aria-pressed={showUnlinked}
          onClick={() => {
            showUnlinkedPref = !showUnlinked;
            setShowUnlinked(!showUnlinked);
          }}
        >
          {`Unlinked cards: ${showUnlinked ? 'shown' : 'hidden'} (${nUnlinked})`}
        </button>
        <button
          type="button"
          class=""
          title="Draw every dependency faintly. Off: only the chain of the hovered or selected card."
          hidden={edges.length === 0}
          aria-pressed={allArrows}
          onClick={() => {
            allArrowsPref = !allArrows;
            setAllArrows(!allArrows);
          }}
        >
          All arrows
        </button>
        <span class="wv-cap" role="group" aria-label="Wave limit" title={CAP_TITLE}>
          Wave limit
          <select
            aria-label="Wave limit unit"
            value={wavePrefs.capUnit}
            onChange={(e) => onCap(e.currentTarget.value, String(wavePrefs.capLimit))}
          >
            <option value="none">Unlimited</option>
            <option value="cards">Cards</option>
            <option value="points">Points</option>
          </select>
          <input
            type="number"
            min="1"
            step="1"
            class="wv-cap-limit"
            aria-label="Wave limit"
            hidden={wavePrefs.capUnit === 'none'}
            value={String(wavePrefs.capLimit)}
            onChange={(e) => onCap(wavePrefs.capUnit, e.currentTarget.value)}
          />
        </span>
        <span class="wv-zoom" role="group" aria-label="Zoom">
          <button type="button" class="" aria-label="Zoom out" onClick={() => zoomCentre(1 / 1.25)}>
            −
          </button>
          <button type="button" class="" aria-label="Fit the board to the view" onClick={fit}>
            Fit
          </button>
          <button type="button" class="" aria-label="Zoom in" onClick={() => zoomCentre(1.25)}>
            +
          </button>
        </span>
        <span class="wv-zoomlabel" aria-live="polite">{`${Math.round(s * 100)}%`}</span>
        <span class="wv-hint">Drag or scroll to pan, Ctrl + wheel to zoom</span>
        <span class="wv-note">
          {onCycle + behind > 0
            ? `${onCycle} on a dependency cycle, ${behind} after one: no wave, see the last column`
            : null}
        </span>
        <span class="wv-note">{capParts.length > 0 ? capParts.join(' · ') : null}</span>
      </div>
      {/* A 2 x 2 grid: corner, wave header strip, lane label strip, board. The board is the scroll
          container; the strips clip and follow its scroll, so cards never slide under them. */}
      <div
        class="wv-view"
        tabIndex={0}
        role="region"
        aria-label="Dependency waves board"
        ref={viewRef}
        onKeyDown={(e) => {
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          if (e.key === '+' || e.key === '=') zoomCentre(1.25);
          else if (e.key === '-') zoomCentre(1 / 1.25);
          else if (e.key === '0') fit();
          else return;
          e.preventDefault();
        }}
      >
        <div class="wv-corner" aria-hidden="true" />
        <div class="wv-headstrip" aria-hidden="true" ref={headRef}>
          <div class="wv-inner" style={{ '--w': px(totalW) }}>
            {l.columns.map((col, i) => {
              const name = col.wave === null ? 'Cycle / after cycle' : `Wave ${col.wave + 1}`;
              return (
                <div
                  key={col.wave ?? 'rest'}
                  class={`wv-head${col.wave === null ? ' rest' : ''}`}
                  title={`${name}: ${plural(col.count, 'card')} shown`}
                  style={{ '--x': px(col.x * s + i * extra), '--w': px(col.width * s + extra) }}
                >
                  <strong>{name}</strong>
                  <span>{`· ${plural(col.count, 'card')}`}</span>
                </div>
              );
            })}
          </div>
        </div>
        <div class="wv-labelstrip" ref={labelRef}>
          <div class="wv-inner" style={{ '--h': px(l.height * s) }}>
            {lanesIn.map((lane, i) => {
              const b = boxes.get(i);
              const title = lane.item ? lane.item.title : 'Ungrouped';
              const meta = b
                ? lane.item
                  ? `#${lane.item.id} · ${plural(b.count, 'card')}`
                  : plural(b.count, 'card')
                : '';
              const parts = (
                <>
                  <span class="wv-lane-title">{title}</span>
                  <span class="wv-lane-meta">{meta || null}</span>
                </>
              );
              const it = lane.item;
              return (
                <div
                  key={lane.key ?? 'u'}
                  class="wv-lane"
                  hidden={!b}
                  style={b ? { '--y': px(b.top * s), '--h': px(b.height * s) } : undefined}
                >
                  {/* The lane box is a div (a button would centre its content); the sticky inner part is the button. */}
                  {it ? (
                    <button
                      type="button"
                      class="wv-lane-inner"
                      title={`${title} #${it.id}`}
                      onClick={() => actions.select(it.id)}
                    >
                      {parts}
                    </button>
                  ) : (
                    <span class="wv-lane-inner">{parts}</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <div class="wv-board" ref={boardRef}>
          <div
            class={`wv-content${allArrows ? ' all-arrows' : ''}`}
            ref={contentRef}
            style={{ '--wz-font': px(BASE_FONT * s), '--w': px(totalW), '--h': px(l.height * s) }}
            onPointerOver={(e) => {
              const id = idOf(e.target);
              if (id !== hovered.current) hover(id);
            }}
            onPointerLeave={() => hover(null)}
            onFocusIn={(e) => hover(idOf(e.target))}
            onFocusOut={() => hover(null)}
          >
            {lanesIn.map((lane, i) => {
              const b = boxes.get(i);
              return (
                <div
                  key={lane.key ?? 'u'}
                  class={`wv-band${i % 2 ? ' odd' : ''}`}
                  hidden={!b}
                  style={b ? { '--y': px(b.top * s), '--h': px(b.height * s), '--w': px(totalW) } : undefined}
                />
              );
            })}
            <svg class="wv-arrows" aria-hidden="true" ref={svgRef} />
            {allCards.map((it) => {
              const c = cardParts.get(it.id);
              const p = l.cards.get(it.id);
              const pos = p ? { '--x': px(p.x * s + colAt(p.x) * extra), '--y': px(p.y * s) } : lastPos.get(it.id);
              if (pos) lastPos.set(it.id, pos);
              return (
                <button
                  key={it.id}
                  type="button"
                  class={`${c?.cls ?? 'wv-card'}${it.id === sel.id ? ' is-selected' : ''}`}
                  aria-pressed={it.id === sel.id}
                  data-id={String(it.id)}
                  title={c?.title}
                  hidden={!p}
                  style={pos}
                  onClick={() => actions.select(it.id)}
                  onDblClick={() => actions.openItem(it.id)}
                >
                  {c?.body}
                </button>
              );
            })}
          </div>
          <NoMatch actions={actions} hidden={l.cards.size > 0} class="wv-none" />
        </div>
      </div>
    </div>
  );
}
