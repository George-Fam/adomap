import {
  Button,
  Caption1,
  Dropdown,
  InfoLabel,
  Input,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  MessageBarTitle,
  Option,
  Toolbar,
  ToolbarButton,
  ToolbarDivider,
  ToolbarGroup,
  ToolbarToggleButton,
  Tooltip,
} from '@fluentui/react-components';
import {
  CheckmarkCircleRegular,
  FlowRegular,
  LinkDismissRegular,
  ScaleFitRegular,
  TargetRegular,
  ZoomInRegular,
  ZoomOutRegular,
} from '@fluentui/react-icons';
import {
  useCallback,
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from 'react';
import { formatNumber } from '../../domain/pace/stats';
import { historicalOrder } from '../../domain/mapModel';
import { heldText, isDone, waitsOn, openEdges, type StatusFilter } from '../../domain/workspace';
import { loadWavePrefs, saveWavePrefs, type WavePrefs } from '../../state/mapPrefs';
import '../../styles/waves.css';
import type { ContentViewProps, WavesViewState } from '../contract';
import { dependencyChain, stateClasses } from '../shared/helpers';
import { ARROW_HEAD_PX, wavesArrowPath, type SameWave } from './arrows';
import { isDialogOpen } from '../app/dialogs';
import { uid } from '../shared/dom';
import { plural } from '../shared/format';
import { DONE_BY_FILTER, showsDone } from '../shared/doneFilter';
import { SATISFIED_NOTE, SVG_NS, arrowMarker, highlightChain, type Arrow } from '../shared/graph';
import { BoardTip, type TipOf } from '../shared/boardTip';
import { KEYS_HINT } from '../shared/boardKeys';
import { factLines, plainFacts, sentence, type CardFacts, type Fact } from '../shared/cardFacts';
import { dragToPan } from '../shared/pan';
import { EmptyState, NoCards, NoMatch, StateBadge } from '../shared/ui';
import { focusChain, focusWanted, leave, lookAt, startAt, type FocusState } from './focus';
import { chainFacts, exactPoints, Folded, hiddenCounts, hiddenText } from './folded';
import { CARD_H, CARD_W, COL_GAP, layoutWaves, linkedIds, PAD, ROW_GAP, SUB_GAP } from './layout';
import { useWaveKeys } from './keys';
import { scheduleWaves } from './schedule';
import { clampScale, fitLane, fitScale, keepsPlace, scrollAfterZoom } from './viewport';

const DRAG_THRESHOLD = 3;
const VIEW_EXTRA = 56;
// Card font size at scale 1, in px; card sizes in waves.css are in em of this.
const BASE_FONT = 13;

// Kept at module scope so data refreshes do not reset view toggles or zoom.
let showUnlinkedPref: boolean | null = null;
let showDonePref = false;
let allArrowsPref = false;
let introClosedPref = false;
let startPref: number | null = null;
let boardPlace: { project: string | undefined; scale: number; left: number; top: number } | null = null;
let scalePref = 1;

const px = (n: number): string => `${Math.round(n * 100) / 100}px`;
const vars = (v: Record<string, string>): CSSProperties => v as CSSProperties;

const CAP_TITLE =
  'Maximum open work per wave, for example the number of people or parallel agents. Unlimited places every card in its earliest wave.\n' +
  'When more cards are ready than fit, cards are ordered by longest chain of open successors, then priority, rank, and ID. ' +
  'The rest move to a later wave and are marked "deferred by wave limit".\n' +
  'Done, removed, and hidden unlinked cards do not use capacity.\n' +
  'Points: a card without points counts as the average of open cards with points (or 1 if none have points). ' +
  'A card larger than the limit still gets its own wave.';

const CAP_UNITS: ReadonlyArray<[WavePrefs['capUnit'], string]> = [
  ['none', 'Unlimited'],
  ['cards', 'Cards'],
  ['points', 'Points'],
];

function onlyUnlinked(n: number): string {
  return `${plural(n, 'card')} with no dependency links ${n === 1 ? 'is' : 'are'} hidden.`;
}

type Props = ContentViewProps & { status: StatusFilter; focusCard: Ref<(id: number) => void>; memory: WavesViewState };

export function WavesView(props: Props) {
  const { ctx, actions } = props;
  const { model } = ctx;
  const { waves } = model;
  const total = model.groups.reduce((n, g) => n + g.cells.reduce((k, c) => k + c.length, 0), 0);
  if (total === 0) return <NoCards ctx={ctx} actions={actions} />;
  if (waves === null)
    return (
      <EmptyState text="No dependencies between the cards shown, so there are no waves. Check the dependency links in Profile → Advanced → Link types." />
    );
  return <Waves {...props} openWaves={waves} />;
}

function Waves({
  ctx,
  actions,
  visible,
  selected: sel,
  openWaves,
  status,
  focusCard,
  memory,
}: Props & {
  openWaves: Map<number, number>;
}) {
  const { model, profile, projectName } = ctx;
  const fixed = useMemo(() => {
    const lanesIn = model.groups.map((g) => ({ key: g.item?.id ?? null, item: g.item, cards: g.cells.flat() }));
    const allCards = lanesIn.flatMap((l) => l.cards);
    return {
      lanesIn,
      allCards,
      linked: linkedIds(model.edges),
      doneIds: new Set(allCards.filter(isDone).map((c) => c.id)),
      itemsById: new Map(allCards.map((c) => [c.id, c])),
      waits: waitsOn(model),
    };
  }, [model]);
  const { lanesIn, allCards, linked, doneIds, itemsById, waits } = fixed;
  const edges = model.edges;
  const total = allCards.length;

  const [showUnlinked, setShowUnlinked] = useState(() => showUnlinkedPref ?? edges.length === 0);
  const [ownShowDone, setShowDone] = useState(showDonePref);
  const showDone = showsDone(ownShowDone, status);
  const doneByFilter = status === 'done';
  const { waves, cycleIds } = useMemo(() => {
    const order = showDone ? historicalOrder(model) : { waves: openWaves, cycles: model.cycles };
    return { waves: order.waves, cycleIds: new Set(order.cycles.flat()) };
  }, [model, openWaves, showDone]);
  const [allArrows, setAllArrows] = useState(allArrowsPref);
  const [scale, setScale] = useState(scalePref);
  const [wavePrefs, setWavePrefs] = useState<WavePrefs>(loadWavePrefs);
  // Raw input text so invalid edits can be typed before reverting on blur.
  const [limitText, setLimitText] = useState(() => String(wavePrefs.capLimit));
  const [focusState, setFocusState] = useState<FocusState>(() => ({
    on: memory.focus ?? null,
    start: startPref !== null && itemsById.has(startPref) ? startPref : null,
    look: null,
  }));
  const start = focusState.look?.start ?? focusState.start;
  const { remember } = actions;
  const capUnitId = useId();
  const hintId = useId();
  const [boardW, setBoardW] = useState(0);

  const viewRef = useRef<HTMLDivElement>(null);
  const boardRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const labelRef = useRef<HTMLDivElement>(null);
  const svgRef = useRef<SVGSVGElement>(null);
  const gfx = useRef<{ paths: Arrow[]; cardEls: Map<number, HTMLElement>; tipId: string; tipOnId: string } | null>(
    null,
  );
  const hovered = useRef<number | null>(null);
  const latest = useRef({
    scale,
    layout: null as ReturnType<typeof layoutWaves> | null,
    selected: sel.id,
    keeps: false,
    look: null as FocusState['look'],
  });
  const pendingScroll = useRef<{ left: number; top: number } | null>(null);
  const moveTo = useRef<number | Element | null>(null);

  const ordering = useMemo(() => (showDone ? edges : openEdges(model)), [showDone, edges, model]);
  const sched = useMemo(
    () =>
      scheduleWaves({
        waves,
        edges: ordering,
        items: itemsById,
        isDone,
        // Hidden unlinked cards are out of the plan: they take no capacity.
        counts: (id) => showUnlinked || linked.has(id),
        cap: { unit: wavePrefs.capUnit, limit: wavePrefs.capLimit },
      }),
    [waves, ordering, itemsById, linked, showUnlinked, wavePrefs],
  );
  const loaded = useCallback((id: number): boolean => showDone || !doneIds.has(id), [showDone, doneIds]);
  const matches = useCallback((id: number): boolean => visible(id) && loaded(id), [visible, loaded]);
  const onBoard = useMemo(
    () => allCards.filter((c) => matches(c.id) && (showUnlinked || linked.has(c.id))).length,
    [allCards, matches, showUnlinked, linked],
  );
  const wantFocus = focusWanted(focusState, onBoard);
  const hasChain = useMemo(() => ordering.some(([a, b]) => matches(a) || matches(b)), [ordering, matches]);
  const focus = useMemo(
    () =>
      wantFocus
        ? focusChain({
            cards: allCards,
            edges,
            ordering,
            waves,
            planned: sched.waves,
            loaded,
            visible: matches,
            start,
          })
        : null,
    [wantFocus, allCards, edges, ordering, waves, sched, loaded, matches, start],
  );
  const shown = focus?.shown;
  const chainStart = focus?.start;
  const rows = useMemo(
    () =>
      shown && chainStart
        ? [{ key: chainStart.id, item: chainStart, cards: allCards.filter((c) => shown.has(c.id)) }]
        : lanesIn,
    [shown, chainStart, allCards, lanesIn],
  );
  const l = useMemo(
    () =>
      layoutWaves({
        lanes: rows,
        waves: sched.waves,
        edges,
        visible: matches,
        showUnlinked: showUnlinked || shown !== undefined,
      }),
    [rows, sched, edges, matches, showUnlinked, shown],
  );

  const capParts: string[] = [];
  if (sched.deferred.size > 0) capParts.push(`${sched.deferred.size} deferred by the wave limit`);
  if (sched.unestimated > 0 && sched.unestimatedCost !== null) {
    const pts = formatNumber(sched.unestimatedCost);
    capParts.push(`${plural(sched.unestimated, 'open card')} without points counted as ${pts} pt each`);
  }
  const nWaves = l.columns.filter((c) => c.wave !== null).length;
  const inPlan = allCards.filter((c) => (shown ? shown.has(c.id) : showDone || !doneIds.has(c.id)));
  const onCycle = inPlan.filter((c) => cycleIds.has(c.id)).length;
  const behind = inPlan.filter((c) => !waves.has(c.id) && !cycleIds.has(c.id)).length;

  // Zoom multiplies positions and sizes in real pixels rather than CSS transform, so nothing is bitmap-scaled.
  // When the waves fit inside the board, distribute spare width across columns while keeping card sizes fixed.
  const s = scale;
  const geo = useMemo(() => {
    const nCols = l.columns.length;
    const reserve = Math.max(0, ARROW_HEAD_PX - PAD * s);
    const extra = nCols > 0 ? Math.max(0, (boardW - l.width * s - reserve) / nCols) : 0;
    const colAt = (x: number): number => {
      let k = 0;
      l.columns.forEach((c, i) => {
        if (x >= c.x) k = i;
      });
      return k;
    };
    return { extra, totalW: l.width * s + reserve + extra * nCols, colAt };
  }, [l, s, boardW]);
  const { extra, totalW, colAt } = geo;
  const placed = useMemo(() => {
    const out = new Map<number, CSSProperties>();
    for (const [id, p] of l.cards) out.set(id, vars({ '--x': px(p.x * s + colAt(p.x) * extra), '--y': px(p.y * s) }));
    return out;
  }, [l, s, colAt, extra]);
  // Remember each card's last position so toggling visibility only flips hidden.
  const [kept, setKept] = useState(() => ({ from: placed, pos: placed as ReadonlyMap<number, CSSProperties> }));
  if (kept.from !== placed) {
    const ids = new Set(allCards.map((it) => it.id));
    setKept({ from: placed, pos: new Map([...[...kept.pos].filter(([id]) => ids.has(id)), ...placed]) });
  }
  const lastPos = kept.pos;
  const boxes = new Map(l.lanes.map((b) => [b.lane, b]));
  const shortest = Math.min(...l.lanes.map((b) => b.height * s));

  const cardParts = useMemo(() => {
    const waveFact = (id: number): Fact => {
      if (cycleIds.has(id)) return { text: 'in a dependency cycle', tone: 'crit' };
      const w = sched.waves.get(id);
      return w === undefined ? { text: 'after a dependency cycle', tone: 'behind' } : { text: `wave ${w + 1}` };
    };
    return new Map(
      allCards.map((it) => {
        const done = isDone(it);
        const ready = !done && ctx.ready.has(it.id);
        const from = sched.deferred.get(it.id);
        const held = done ? null : heldText(waits.get(it.id) ?? []);
        const cls = ['wv-card', ...stateClasses(it, profile)];
        if (done) cls.push('is-done');
        if (ready) cls.push('is-ready');
        if (cycleIds.has(it.id)) cls.push('is-cycle');
        else if (!waves.has(it.id)) cls.push('is-behind');
        if (from !== undefined) cls.push('is-deferred');
        if (held !== null) cls.push('is-held');
        const facts: CardFacts = {
          item: it,
          pct: null,
          lines: factLines([
            sentence([
              waveFact(it.id),
              ready && { text: 'ready to start' },
              from !== undefined && { text: `ready in wave ${from + 1}, deferred by wave limit` },
            ]),
            sentence([held !== null && { text: `waiting on ${held}`, tone: 'behind' }]),
          ]),
        };
        const body = (
          <>
            <span className="wv-card-top">
              {done && (
                <span className="wv-done" aria-hidden="true">
                  ✓
                </span>
              )}
              <StateBadge item={it} profile={profile} className="wv-chip" inTip />
              <span className="wv-id">{`#${it.id}`}</span>
              {it.points !== null && <span className="wv-pts">{`${formatNumber(it.points)} pt`}</span>}
              <span className="wv-deferred" hidden={from === undefined}>
                {from === undefined ? null : `⇥ ready W${from + 1}`}
              </span>
            </span>
            <span className="wv-title">{it.title}</span>
            {held !== null && <span className="wv-held">{`Waiting on ${held}`}</span>}
          </>
        );
        return [it.id, { cls: cls.join(' '), facts, label: plainFacts(facts), body }];
      }),
    );
  }, [allCards, ctx.ready, sched, profile, cycleIds, waves, waits]);

  const hiddenParts = useMemo(() => {
    const out = new Map<number, { text: string; facts: CardFacts; label: string }>();
    for (const [id, h] of focus?.hidden ?? []) {
      const base = cardParts.get(id)?.facts;
      if (!base) continue;
      const text = hiddenText(h);
      const facts = { ...base, lines: [...base.lines, ...factLines([sentence([{ text }])])] };
      out.set(id, { text, facts, label: plainFacts(facts) });
    }
    return out;
  }, [focus, cardParts]);

  const tipOf = useCallback<TipOf>(
    (el) => {
      const id = Number(el.dataset['id']);
      return hiddenParts.get(id)?.facts ?? cardParts.get(id)?.facts ?? null;
    },
    [cardParts, hiddenParts],
  );

  function setChain(): void {
    const g = gfx.current;
    const content = contentRef.current;
    if (!g || !content) return;
    const id = hovered.current ?? latest.current.selected;
    const reachable = id !== null && g.cardEls.has(id) && linked.has(id) && (!shown || shown.has(id));
    const chain = reachable ? dependencyChain(id, edges) : null;
    highlightChain(content, g.cardEls, g.paths, chain, 'on', (path, on) => {
      const lit = on || (chain === null && shown !== undefined);
      if (lit) path.classList.add('on');
      const marker = `url(#${lit ? g.tipOnId : g.tipId})`;
      if (path.getAttribute('marker-end') !== marker) path.setAttribute('marker-end', marker);
    });
  }

  // Save the whole board position continuously: automatic focus starts after filters have already redrawn it.
  // Keep it outside the component, tied to its project, so it survives tab changes.
  const keepPlace = useCallback((): void => {
    const board = boardRef.current;
    if (!board || !latest.current.keeps) return;
    boardPlace = {
      project: projectName,
      scale: latest.current.scale,
      left: board.scrollLeft,
      top: board.scrollTop,
    };
  }, [projectName]);

  // Keep header and label strips synced with the board; focus inside a strip can scroll it directly.
  const syncStrips = useCallback((): void => {
    const board = boardRef.current;
    const head = headRef.current;
    const label = labelRef.current;
    if (!board || !head || !label) return;
    if (head.scrollLeft !== board.scrollLeft) head.scrollLeft = board.scrollLeft;
    if (label.scrollTop !== board.scrollTop) label.scrollTop = board.scrollTop;
  }, []);

  const zoomTo = useCallback((next: number, ax: number, ay: number): void => {
    const board = boardRef.current;
    const from = latest.current.scale;
    const to = clampScale(next);
    if (!board || to === from) return;
    pendingScroll.current = scrollAfterZoom({ left: board.scrollLeft, top: board.scrollTop }, from, to, ax, ay);
    scalePref = to;
    latest.current.scale = to;
    setScale(to);
  }, []);
  function zoomCentre(f: number): void {
    const board = boardRef.current;
    if (board) zoomTo(latest.current.scale * f, board.clientWidth / 2, board.clientHeight / 2);
  }
  function fit(): void {
    const board = boardRef.current;
    const lay = latest.current.layout;
    if (!board || !lay || board.clientWidth < 1) return;
    const to = fitScale(board.clientWidth, board.clientHeight, lay.width + ARROW_HEAD_PX, lay.height);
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

  const setZoom = useCallback((to: number, left: number, top: number): void => {
    pendingScroll.current = { left, top };
    scalePref = to;
    latest.current.scale = to;
    setScale(to);
  }, []);
  // Reset manual focus to 100% at the chain start so a zoomed-out board does not leave tiny cards.
  const showChain = useCallback(
    (id: number | null): void => {
      setZoom(1, 0, 0);
      moveTo.current = id;
    },
    [setZoom],
  );
  function focusOn(id: number | null): void {
    if (!focusState.look) startPref = id;
    setFocusState(startAt(focusState, id));
    showChain(id);
  }
  useImperativeHandle(focusCard, () => (id) => {
    const needsDone = doneIds.has(id) && !showDone;
    if (needsDone) setShowDone(true);
    setFocusState(
      lookAt(focusState, {
        start: id,
        doneShown: needsDone,
        overChain: focus !== null,
        scale: latest.current.scale,
      }),
    );
    showChain(id);
  });
  const toBoard = useCallback((): void => {
    const back = boardPlace?.project === projectName ? boardPlace : null;
    const at = document.activeElement;
    setZoom(back?.scale ?? latest.current.scale, back?.left ?? 0, back?.top ?? 0);
    if (at?.closest('.wv')) moveTo.current = at;
  }, [projectName, setZoom]);
  const { look } = focusState;
  // Leaving the tab ends a look too: the next board gets the zoom from before it.
  useEffect(
    () => () => {
      scalePref = latest.current.look?.scale ?? scalePref;
    },
    [],
  );
  const chainBefore = look?.overChain ?? false;
  const leaveFocus = useCallback((): void => {
    setFocusState(leave(focusState));
    if (look === null) remember?.({ focus: false });
    if (look?.doneShown) setShowDone(false);
    if (look?.overChain) {
      setZoom(look.scale, 0, 0);
      moveTo.current = focusState.start;
    } else toBoard();
  }, [focusState, look, remember, setZoom, toBoard]);
  // The switch in the toolbar is always a choice, also during a look from the side panel.
  function switchFocus(on: boolean): void {
    remember?.({ focus: on });
    if (on) focusOn(start);
    else {
      setFocusState({ ...focusState, on: false, look: null });
      if (look?.doneShown) setShowDone(false);
      toBoard();
    }
  }

  const focusing = focus !== null;
  const gone = start !== null && !itemsById.has(start);
  useEffect(() => {
    if (!focusing) return;
    // Capture whether the panel is open before it handles Escape, so one press cannot both close it and leave focus.
    let panelOpen = false;
    const before = (): void => {
      panelOpen = latest.current.selected !== null;
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape' || e.defaultPrevented || panelOpen || isDialogOpen()) return;
      if (e.target instanceof Element && e.target.closest('input, textarea')) return;
      leaveFocus();
    };
    document.addEventListener('keydown', before, true);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', before, true);
      document.removeEventListener('keydown', onKey);
    };
  }, [focusing, leaveFocus]);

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
    const open = new Set(openEdges(model));
    const paths = edges.map((edge) => {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('class', open.has(edge) ? 'wv-arrow' : 'wv-arrow is-satisfied');
      path.setAttribute('marker-end', `url(#${tipId})`);
      svg.append(path);
      return { path, edge };
    });
    const cardEls = new Map<number, HTMLElement>();
    for (const c of content.querySelectorAll<HTMLElement>('.wv-card')) cardEls.set(Number(c.dataset['id']), c);
    gfx.current = { paths, cardEls, tipId, tipOnId };

    board.addEventListener('scroll', syncStrips, { passive: true });
    board.addEventListener('scroll', keepPlace, { passive: true });
    const onLabel = (): void => {
      if (label.scrollTop !== board.scrollTop) board.scrollTop = label.scrollTop;
    };
    const onHead = (): void => {
      if (head.scrollLeft !== board.scrollLeft) board.scrollLeft = head.scrollLeft;
    };
    label.addEventListener('scroll', onLabel);
    head.addEventListener('scroll', onHead);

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

    const stopPan = dragToPan(view, board, {
      activeClass: 'is-dragging',
      ignore: 'button',
      threshold: DRAG_THRESHOLD,
      capture: 'down',
    });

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
      board.removeEventListener('scroll', keepPlace);
      label.removeEventListener('scroll', onLabel);
      head.removeEventListener('scroll', onHead);
      svg.replaceChildren();
      gfx.current = null;
    };
  }, [allCards, edges, model, syncStrips, keepPlace, zoomTo]);

  useLayoutEffect(() => {
    const g = gfx.current;
    const svg = svgRef.current;
    const board = boardRef.current;
    if (!g || !svg || !board) return;
    svg.setAttribute('width', String(Math.ceil(geo.totalW)));
    svg.setAttribute('height', String(Math.ceil(l.height * s)));
    const box = (p: { x: number; y: number }): { left: number; top: number; width: number; height: number } => ({
      left: p.x * s + geo.colAt(p.x) * geo.extra,
      top: p.y * s,
      width: CARD_W * s,
      height: CARD_H * s,
    });
    const sub = (col: { x: number }, p: { x: number }): number => Math.round((p.x - col.x) / (CARD_W + SUB_GAP));
    const sameWave = (a: { x: number }, b: { x: number }): SameWave | null => {
      const k = geo.colAt(a.x);
      const col = l.columns[k];
      if (!col || k !== geo.colAt(b.x)) return null;
      const fromSub = sub(col, a);
      // The last column also gets the spare width spread over the board; others have the column gap.
      const rightRoom =
        fromSub < col.subs - 1 ? SUB_GAP * s : (k === l.columns.length - 1 ? PAD : COL_GAP) * s + geo.extra;
      return { fromSub, toSub: sub(col, b), subGap: SUB_GAP * s, rowGap: ROW_GAP * s, rightRoom };
    };
    for (const { path, edge } of g.paths) {
      const a = l.cards.get(edge[0]);
      const b = l.cards.get(edge[1]);
      path.classList.toggle('gone', !a || !b);
      path.setAttribute('d', a && b ? wavesArrowPath(box(a), box(b), sameWave(a, b)) : '');
    }
    const at = pendingScroll.current;
    if (at) {
      pendingScroll.current = null;
      board.scrollLeft = at.left;
      board.scrollTop = at.top;
    }
    syncStrips();
  }, [l, s, geo, syncStrips]);

  useLayoutEffect(() => {
    latest.current = {
      scale,
      layout: l,
      selected: sel.id,
      look: focusState.look,
      keeps: keepsPlace(focusState.look ? true : focusState.on, focusing, l.cards.size),
    };
    keepPlace();
  });
  useLayoutEffect(() => {
    const board = boardRef.current;
    if (!focusing || !board) return;
    board.scrollLeft = 0;
    board.scrollTop = 0;
  }, [focusing]);
  // A switch can remove or hide the focused folded line or chain title.
  // Move focus to the board when that happens so it does not fall to the page.
  useLayoutEffect(() => {
    const to = moveTo.current;
    moveTo.current = null;
    if (to === null) return;
    const el = typeof to === 'number' ? gfx.current?.cardEls.get(to) : to;
    const there = el instanceof HTMLElement && el.isConnected && el.offsetParent !== null;
    (there ? el : viewRef.current)?.focus({ preventScroll: true });
  });
  const keys = useWaveKeys(viewRef, boardRef, l, sel.id);
  // A render may rewrite the classes of the board and the cards: put the chain back.
  useLayoutEffect(() => setChain());
  useLayoutEffect(() => {
    const card = sel.id === null ? null : (gfx.current?.cardEls.get(sel.id) ?? null);
    if (card && !card.hidden) card.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [sel]);

  const idOf = (t: EventTarget | null): number | null => {
    const c = t instanceof Element ? t.closest<HTMLElement>('.wv-card') : null;
    return c ? Number(c.dataset['id']) : null;
  };
  const hover = (id: number | null): void => {
    hovered.current = id;
    setChain();
  };

  const onCap = (unit: WavePrefs['capUnit'], limit: string): void => {
    setLimitText(limit);
    const n = Number(limit);
    const next: WavePrefs = {
      ...wavePrefs,
      capUnit: unit,
      capLimit: Number.isFinite(n) && n > 0 ? n : wavePrefs.capLimit,
    };
    if (next.capUnit === wavePrefs.capUnit && next.capLimit === wavePrefs.capLimit) return;
    saveWavePrefs(next);
    setWavePrefs(next);
  };

  const introOpen = !wavePrefs.introClosed && !introClosedPref;
  const closeIntro = (): void => {
    const next: WavePrefs = { ...wavePrefs, introClosed: true };
    introClosedPref = true;
    saveWavePrefs(next);
    setWavePrefs(next);
    moveTo.current = viewRef.current;
  };

  const nUnlinked = l.unlinked;
  const pickUnlinked = (on: boolean): void => {
    showUnlinkedPref = on;
    setShowUnlinked(on);
  };
  const checked = [showDone && 'done', showUnlinked && 'unlinked', allArrows && 'arrows', focus && 'focus'].filter(
    (v): v is string => typeof v === 'string',
  );
  const awayCards = focus ? focus.away.filtered + focus.away.done : 0;
  const others = allCards.filter((c) => !ctx.isOwn(c) && (!focus || loaded(c.id))).length;
  const ofOthers = others > 0 ? ` (${others} of other teams)` : '';
  const countText = focus
    ? `${focus.cards} of ${plural(focus.total, showDone ? 'card' : 'open card')}${ofOthers} · chain ${focus.rank} of ${focus.folds.length + 1}` +
      (awayCards > 0 ? ` · ${hiddenCounts({ cards: awayCards, links: focus.away.links })} hidden in this chain` : '')
    : `${l.cards.size} of ${plural(total, 'card')}${ofOthers} · ${plural(nWaves, 'wave')} shown`;
  return (
    <div className="wv">
      <Toolbar
        className="wv-bar"
        size="small"
        aria-label="Waves"
        checkedValues={{ show: checked }}
        onCheckedValueChange={(_, d) => {
          const on = new Set(d.checkedItems);
          // The toolbar reports all pressed buttons at once. While the Status filter forces done cards on, Show done counts as pressed,
          // so another button (such as Unlinked cards) would overwrite the saved choice.
          if (!doneByFilter) {
            showDonePref = on.has('done');
            setShowDone(showDonePref);
          }
          pickUnlinked(on.has('unlinked'));
          allArrowsPref = on.has('arrows');
          setAllArrows(allArrowsPref);
          if (on.has('focus') !== focusing) switchFocus(!focusing);
        }}
      >
        <Caption1 className="wv-count">{countText}</Caption1>
        <span className="sr-only" role="status">
          {focus
            ? `${gone ? `Previously chosen card no longer on this board: #${start}. ` : ''}Showing the chain of #${focus.start.id} ${focus.start.title}: ${countText}`
            : `Whole board: ${countText}`}
        </span>
        {edges.length > 0 && (
          <Tooltip
            relationship="description"
            content="Show one card and its full chain of links before and after it. Fold the rest into group summaries. Focus starts by itself above 40 cards until you switch it yourself. adomap then remembers your choice for this project. To leave, turn Focus off or press Escape. If the side panel is open, press Escape twice."
          >
            <ToolbarToggleButton
              name="show"
              value="focus"
              appearance="subtle"
              icon={<TargetRegular />}
              disabledFocusable={!hasChain && !focusing}
            >
              Focus
            </ToolbarToggleButton>
          </Tooltip>
        )}
        {doneIds.size > 0 && (
          <Tooltip
            relationship="description"
            content={
              (doneByFilter ? `${DONE_BY_FILTER}. ` : '') +
              'Completed and removed cards. When hidden, waves count open work only. ' +
              'Showing them numbers waves by the whole dependency chain, including finished work. ' +
              'Either way, readiness does not change: a card is ready when no link it waits on is open. ' +
              'A link stops blocking once either linked item is done.'
            }
          >
            <ToolbarToggleButton
              name="show"
              value="done"
              appearance="subtle"
              icon={<CheckmarkCircleRegular />}
              disabledFocusable={doneByFilter}
            >
              {`Show done (${doneIds.size})`}
            </ToolbarToggleButton>
          </Tooltip>
        )}
        {!focusing && nUnlinked > 0 && edges.length > 0 && (
          <Tooltip
            relationship="description"
            content="Cards with no dependency links. They can start any time, so they appear in wave 1."
          >
            <ToolbarToggleButton name="show" value="unlinked" appearance="subtle" icon={<LinkDismissRegular />}>
              {`Unlinked cards: ${showUnlinked ? 'shown' : 'hidden'} (${nUnlinked})`}
            </ToolbarToggleButton>
          </Tooltip>
        )}
        {edges.length > 0 && (
          <Tooltip
            relationship="description"
            content={`Show all dependency arrows faintly. When off, only the hovered or selected card's chain is shown. ${SATISFIED_NOTE}`}
          >
            <ToolbarToggleButton name="show" value="arrows" appearance="subtle" icon={<FlowRegular />}>
              All arrows
            </ToolbarToggleButton>
          </Tooltip>
        )}
        <ToolbarDivider />
        <ToolbarGroup className="wv-cap" role="group" aria-label="Wave limit">
          <InfoLabel size="small" htmlFor={capUnitId} info={<span className="wv-cap-info">{CAP_TITLE}</span>}>
            Wave limit
          </InfoLabel>
          <Dropdown
            id={capUnitId}
            size="small"
            className="wv-cap-unit"
            aria-label="Wave limit unit"
            value={CAP_UNITS.find(([u]) => u === wavePrefs.capUnit)?.[1] ?? ''}
            selectedOptions={[wavePrefs.capUnit]}
            onOptionSelect={(_, d) => {
              const u = d.optionValue === 'cards' || d.optionValue === 'points' ? d.optionValue : 'none';
              onCap(u, limitText);
            }}
          >
            {CAP_UNITS.map(([u, label]) => (
              <Option key={u} value={u}>
                {label}
              </Option>
            ))}
          </Dropdown>
          {wavePrefs.capUnit !== 'none' && (
            <Input
              size="small"
              type="number"
              min={1}
              step={1}
              className="wv-cap-limit"
              aria-label="Wave limit"
              value={limitText}
              onChange={(_, d) => onCap(wavePrefs.capUnit, d.value)}
              onBlur={() => setLimitText(String(wavePrefs.capLimit))}
            />
          )}
        </ToolbarGroup>
        <ToolbarDivider />
        <ToolbarGroup className="wv-zoom" role="group" aria-label="Zoom">
          <Tooltip relationship="label" content="Zoom out">
            <ToolbarButton appearance="subtle" icon={<ZoomOutRegular />} onClick={() => zoomCentre(1 / 1.25)} />
          </Tooltip>
          <Tooltip relationship="description" content="Fit the board to the view">
            <ToolbarButton appearance="subtle" icon={<ScaleFitRegular />} onClick={fit}>
              Fit
            </ToolbarButton>
          </Tooltip>
          <Tooltip relationship="label" content="Zoom in">
            <ToolbarButton appearance="subtle" icon={<ZoomInRegular />} onClick={() => zoomCentre(1.25)} />
          </Tooltip>
        </ToolbarGroup>
        <Caption1 className="wv-zoomlabel" aria-live="polite">{`${Math.round(s * 100)}%`}</Caption1>
        <Caption1 className="wv-hint">Drag or scroll to pan, Ctrl + wheel to zoom</Caption1>
        {onCycle + behind > 0 && (
          <Caption1 className="wv-note">{`${onCycle} in a dependency cycle, ${behind} after a cycle (no wave; shown in the last column)`}</Caption1>
        )}
        {capParts.length > 0 && <Caption1 className="wv-note">{capParts.join(' · ')}</Caption1>}
      </Toolbar>
      {introOpen && (
        <MessageBar intent="info" className="wv-intro">
          <MessageBarBody>
            <MessageBarTitle>How to read Waves</MessageBarTitle>
            Links put cards in waves after those they wait on. Wave 1 waits on no open card. Focus shows one chain at a
            time and stays as you left it.
          </MessageBarBody>
          <MessageBarActions>
            <Button onClick={closeIntro}>Got it</Button>
          </MessageBarActions>
        </MessageBar>
      )}
      {/* Separate scroll strips instead of sticky headers so cards never slide underneath them. */}
      <div
        className="wv-view"
        style={
          focusing
            ? { flex: `0 1 ${Math.ceil(VIEW_EXTRA + Math.max(l.height * Math.max(s, 1), CARD_H))}px` }
            : undefined
        }
        // Only a place for the focus when no card is left: the Tab stop is one of the cards.
        tabIndex={-1}
        role="region"
        aria-label="Dependency waves board"
        aria-describedby={hintId}
        ref={viewRef}
        {...keys}
        // The strips follow the board one frame later, and a late scroll event of theirs would put the board back where
        // it was. Before too: Tab scrolls a strip on its own.
        onFocus={(e) => {
          syncStrips();
          keys.onFocus(e);
          syncStrips();
        }}
        onKeyDown={(e) => {
          keys.onKeyDown(e);
          if (e.ctrlKey || e.metaKey || e.altKey) return;
          if (e.key === '+' || e.key === '=') zoomCentre(1.25);
          else if (e.key === '-') zoomCentre(1 / 1.25);
          else if (e.key === '0') fit();
          else return;
          e.preventDefault();
        }}
      >
        <div className="wv-corner" aria-hidden="true">
          {focusing && <strong>Chain</strong>}
        </div>
        <div className="wv-headstrip" ref={headRef}>
          <div className="wv-inner" style={vars({ '--w': px(totalW) })}>
            {l.columns.map((col, i) => {
              const name = col.wave === null ? 'Cycle / after cycle' : `Wave ${col.wave + 1}`;
              return (
                <div
                  key={col.wave ?? 'rest'}
                  className={`wv-head${col.wave === null ? ' rest' : ''}`}
                  title={`${name}: ${plural(col.count, 'card')} shown`}
                  style={vars({ '--x': px(col.x * s + i * extra), '--w': px(col.width * s + extra) })}
                >
                  <strong>
                    {col.wave === null ? (
                      name
                    ) : (
                      <>
                        <span className="wv-head-full">{name}</span>
                        <span className="wv-head-short" aria-hidden="true">{`W${col.wave + 1}`}</span>
                      </>
                    )}
                  </strong>
                  <span>
                    {`· ${col.count}`}
                    <span className="wv-head-unit">{col.count === 1 ? ' card' : ' cards'}</span>
                    {col.wave === 0 && !showDone && <span className="wv-head-now"> · no open dependencies</span>}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
        <div className="wv-labelstrip" ref={labelRef}>
          <div className="wv-inner" style={vars({ '--h': px(l.height * s) })}>
            {rows.map((lane, i) => {
              const b = boxes.get(i);
              const title = lane.item ? lane.item.title : 'Ungrouped';
              const meta = b
                ? focus
                  ? chainFacts(focus)
                  : lane.item
                    ? `#${lane.item.id} · ${plural(b.count, 'card')}`
                    : plural(b.count, 'card')
                : '';
              const fit = fitLane(b ? b.height * s : 0, shortest);
              const parts = (
                <>
                  <span className="wv-lane-title">{title}</span>
                  <span className="wv-lane-meta">{meta || null}</span>
                </>
              );
              const it = lane.item;
              return (
                <div
                  key={lane.key ?? 'u'}
                  className={`wv-lane${fit.inline ? ' inline' : ''}`}
                  hidden={!b}
                  style={
                    b
                      ? vars({
                          '--y': px(b.top * s),
                          '--h': px(b.height * s),
                          '--lk': String(fit.k),
                          '--ln': String(fit.lines),
                        })
                      : undefined
                  }
                >
                  {/* The lane box is a div (a button would centre its content); the sticky inner part is the button. */}
                  {it ? (
                    <button
                      type="button"
                      className="wv-lane-inner"
                      data-lane={i}
                      title={`${title} #${it.id}${focus ? exactPoints(focus) : ''}`}
                      onClick={() => actions.select(it.id)}
                    >
                      {parts}
                    </button>
                  ) : (
                    <span className="wv-lane-inner">{parts}</span>
                  )}
                </div>
              );
            })}
          </div>
        </div>
        <div
          className="wv-board"
          // Firefox makes every scrolling box a Tab stop of its own.
          tabIndex={-1}
          ref={boardRef}
          // A message button disappears with its message, so the board takes the keyboard focus.
          onClick={(e) => {
            if (e.target instanceof Element && e.target.closest('.wv-none button')) moveTo.current = viewRef.current;
          }}
        >
          <div
            className={`wv-content${allArrows ? ' all-arrows' : ''}`}
            ref={contentRef}
            style={vars({ '--wz-font': px(BASE_FONT * s), '--w': px(totalW), '--h': px(l.height * s) })}
            onPointerOver={(e) => {
              const id = idOf(e.target);
              if (id !== hovered.current) hover(id);
            }}
            onPointerLeave={() => hover(null)}
            onFocus={(e) => hover(idOf(e.target))}
            onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && hover(null)}
          >
            {rows.map((lane, i) => {
              const b = boxes.get(i);
              return (
                <div
                  key={lane.key ?? 'u'}
                  className={`wv-band${i % 2 ? ' odd' : ''}`}
                  hidden={!b}
                  style={b ? vars({ '--y': px(b.top * s), '--h': px(b.height * s), '--w': px(totalW) }) : undefined}
                />
              );
            })}
            <svg className="wv-arrows" aria-hidden="true" ref={svgRef} />
            {allCards.map((it) => {
              const c = cardParts.get(it.id);
              const pos = placed.get(it.id) ?? lastPos.get(it.id);
              const hid = hiddenParts.get(it.id);
              return (
                <button
                  key={it.id}
                  type="button"
                  className={`${c?.cls ?? 'wv-card'}${hid ? ' has-hidden' : ''}${it.id === sel.id ? ' is-selected' : ''}`}
                  aria-pressed={it.id === sel.id}
                  data-id={String(it.id)}
                  data-tip="card"
                  aria-label={hid?.label ?? c?.label}
                  hidden={!placed.has(it.id)}
                  style={pos}
                  onClick={() => actions.select(it.id)}
                  onDoubleClick={() => actions.openItem(it.id)}
                >
                  {c?.body}
                  {hid && <span className="wv-hid">{`+${hid.text}`}</span>}
                </button>
              );
            })}
          </div>
          <NoMatch
            actions={actions}
            hidden={focusing || l.cards.size > 0 || l.hiddenUnlinked > 0}
            className="wv-none"
          />
          <EmptyState
            text="Every card in this chain is hidden by search, filters or because Show done is off."
            action={
              actions.clearFilters && focus && loaded(focus.start.id)
                ? { label: 'Clear filters', run: actions.clearFilters }
                : undefined
            }
            hidden={!focusing || l.cards.size > 0}
            className="wv-none"
          />
          <EmptyState
            text={onlyUnlinked(l.hiddenUnlinked)}
            action={{ label: 'Show unlinked cards', run: () => pickUnlinked(true) }}
            hidden={focusing || l.cards.size > 0 || l.hiddenUnlinked === 0}
            className="wv-none"
          />
        </div>
      </div>
      {focus && (
        <Folded
          key={focus.start.id}
          focus={focus}
          open={!showDone}
          onFocus={focusOn}
          onLeave={leaveFocus}
          toChain={chainBefore}
        />
      )}
      <span id={hintId} hidden>
        {KEYS_HINT}
      </span>
      <BoardTip board={boardRef} profile={profile} tipOf={tipOf} />
    </div>
  );
}
