import type { MapColumn } from '../../domain/mapModel';
import type { Conflict, ConflictKind } from '../../domain/roadmapConflicts';
import { chain, type Links } from '../../domain/workspace';
import { s as svg } from '../shared/chart/svg';
import { h, uid } from '../shared/dom';
import { plural } from '../shared/format';
import { arrowMarker } from '../shared/graph';
import { cubicPath } from '../shared/helpers';

const NS = 'rm-dep';
const KIND_LABEL: Record<ConflictKind, string> = {
  unplanned: 'No sprint yet',
  same: 'Same sprint',
  before: 'Too early',
};

export function conflictText(
  c: Conflict,
  cols: readonly MapColumn[],
  span: (id: number) => { first: number; last: number } | null,
  title: (id: number) => string,
): string {
  const ps = span(c.pred);
  const ss = span(c.succ);
  const sName = ss ? (cols[ss.first]?.name ?? '?') : '?';
  if (c.kind === 'unplanned' || !ps)
    return `${title(c.pred)} has no sprint, but ${title(c.succ)} is planned in ${sName}`;
  const pName = cols[ps.last]?.name ?? '?';
  if (c.kind === 'same') return `${title(c.succ)} starts in ${sName}, the same sprint ${title(c.pred)} ends`;
  // On the whole project's axis, another team's sprints share columns: judged by their dates.
  if (sName === pName) return `${title(c.succ)} starts before ${title(c.pred)} ends, both in ${pName}`;
  return `${title(c.succ)} starts in ${sName}, before ${title(c.pred)} ends in ${pName}`;
}

export function ConflictMark({ n, soft }: { n: number; soft: boolean }) {
  return (
    <span
      className={`rm-mark rm-conflict${soft ? ' rm-conflict-soft' : ''}`}
      role="img"
      aria-label={plural(n, 'planning conflict')}
      title={`${plural(n, 'planning conflict')}: select the bar to show dependency arrows`}
    >
      <span className="rm-conflict-glyph" aria-hidden="true">
        ⚠
      </span>
      {String(n)}
    </span>
  );
}

export interface DepsHost {
  scroll: HTMLElement;
  grid: HTMLElement;
  wrap: HTMLElement;
  // Width of the pinned label column; dependency lines are clipped so they never draw over it.
  labelW: number;
  edges: ReadonlyArray<readonly [number, number]>;
  openEdges: ReadonlyArray<readonly [number, number]>;
  links: Links;
  conflicts: readonly Conflict[];
  anchor(id: number): { bar: HTMLElement | null; row: HTMLElement } | null;
  listed(id: number): boolean;
  allArrows: boolean;
}

export interface Deps {
  redraw(): void;
  setSelected(id: number | null): void;
  hover(id: number | null): void;
  setAll(on: boolean): void;
  next(): Conflict | undefined;
  reveal(id: number): void;
  destroy(): void;
}

type Pt = { x: number; y: number };

export function attachDeps(host: DepsHost): Deps {
  const { scroll, grid, conflicts } = host;
  const bad = new Map<string, Conflict>(conflicts.map((c) => [`${c.pred}>${c.succ}`, c]));
  const open = new Set(host.openEdges);
  let selected: number | null = null;
  let hovered: number | null = null;
  let all = host.allArrows;
  let cursor = -1;

  const paths = svg('g', {});
  // Unique in the page: a marker id another board also used would point at the other's marker.
  const arrowId = uid(`${NS}-arrow`);
  const layer = svg(
    'svg',
    { class: `${NS}-layer`, 'aria-hidden': 'true' },
    svg('defs', {}, arrowMarker(arrowId)),
    paths,
  );
  const pills = h('div', { class: `${NS}-pills`, 'aria-hidden': 'true' });
  const { wrap } = host;
  wrap.append(layer, pills);

  const focus = (): number | null => hovered ?? selected;

  function next(): Conflict | undefined {
    const shown = conflicts.filter((c) => host.listed(c.succ));
    if (shown.length === 0) return undefined;
    cursor = (cursor + 1) % shown.length;
    return shown[cursor];
  }

  // Scroll past the pinned label column so the bar is not hidden under it.
  function reveal(id: number): void {
    const a = host.anchor(id);
    if (!a) return;
    a.row.scrollIntoView({ block: 'center', inline: 'nearest' });
    if (!a.bar) return;
    const s = scroll.getBoundingClientRect();
    const b = a.bar.getBoundingClientRect();
    const left = s.left + host.labelW;
    if (b.left < left || b.right > s.right) scroll.scrollLeft += b.left - left - 24;
  }

  const point = (id: number, side: 'out' | 'in' | 'left'): (Pt & { open: boolean }) | null => {
    const a = host.anchor(id);
    if (!a) return null;
    const g = grid.getBoundingClientRect();
    if (a.bar) {
      const r = a.bar.getBoundingClientRect();
      return {
        x: (side === 'out' ? r.right - 3 : r.left + (side === 'in' ? 3 : 0)) - g.left,
        y: r.top + r.height / 2 - g.top,
        open: false,
      };
    }
    const r = a.row.getBoundingClientRect();
    const lab = a.row.querySelector('.rm-label')?.getBoundingClientRect();
    return { x: (lab ? lab.right : r.left) + 10 - g.left, y: r.top + r.height / 2 - g.top, open: true };
  };

  // A backwards conflict cannot curve forwards, so draw a left-side bracket.
  function bracket(p: Pt, s: Pt): string {
    const bx = Math.min(p.x, s.x) - 14;
    const r = Math.min(8, Math.abs(s.y - p.y) / 2);
    const d = s.y > p.y ? 1 : -1;
    return `M${p.x},${p.y} H${bx + r} Q${bx},${p.y} ${bx},${p.y + d * r} V${s.y - d * r} Q${bx},${s.y} ${bx + r},${s.y} H${s.x}`;
  }

  function curve(p: Pt, s: Pt): string {
    const dx = s.x - p.x;
    const k = dx > 40 ? Math.min(dx / 2, 90) : 36;
    return cubicPath(p.x, p.y, s.x, s.y, k);
  }

  const clip = (): void => {
    wrap.style.clipPath = `inset(0 0 0 ${Math.round(scroll.scrollLeft + host.labelW)}px)`;
  };

  function redraw(): void {
    paths.replaceChildren();
    pills.replaceChildren();
    clip();
    const f = focus();
    if (f === null && !all) return;
    layer.setAttribute('width', String(grid.scrollWidth));
    layer.setAttribute('height', String(grid.scrollHeight));
    let near: Set<number> | null = null;
    if (f !== null) {
      const c = chain(f, host.links);
      near = new Set([f, ...c.upstream, ...c.downstream]);
    }
    // Conflicting lines last, so they sit on top.
    const list = [...host.edges].sort(
      (x, y) => Number(bad.has(`${x[0]}>${x[1]}`)) - Number(bad.has(`${y[0]}>${y[1]}`)),
    );
    // Every point measured first, then the lines and pills added: no layout between two measures.
    const drawn = list.flatMap((edge) => {
      const [p, s] = edge;
      const c = bad.get(`${p}>${s}`);
      const inChain = !!near && near.has(p) && near.has(s);
      if (!all && !inChain) return [];
      const back = !!c && c.kind !== 'unplanned';
      const a = point(p, back ? 'left' : 'out');
      const z = point(s, 'in');
      if (!a || !z || host.anchor(s)?.bar == null) return [];
      // Right of both bars, on the predecessor's row: clear of the bracket and the row borders.
      const ends = c && back ? [point(p, 'out'), point(s, 'out')].map((e) => e?.x ?? 0) : [];
      return [{ p, s, c, satisfied: !open.has(edge), inChain, back, a, z, ends }];
    });
    for (const { p, s, c, satisfied, inChain, back, a, z, ends } of drawn) {
      const direct = f !== null && (p === f || s === f);
      const faint = all && f !== null && !inChain && !c;
      const cls = [
        `${NS}-line`,
        c ? `${NS}-bad ${NS}-${c.kind}` : '',
        direct ? `${NS}-direct` : '',
        all && !direct && !c ? `${NS}-all` : '',
        satisfied ? `${NS}-satisfied` : '',
        faint ? `${NS}-dim` : '',
      ]
        .filter(Boolean)
        .join(' ');
      paths.append(
        svg('path', { d: back ? bracket(a, z) : curve(a, z), class: cls, 'marker-end': `url(#${arrowId})` }),
      );
      if (a.open) {
        paths.append(
          svg('circle', { cx: a.x, cy: a.y, r: 3.5, class: `${NS}-open${c ? ` ${NS}-bad ${NS}-${c.kind}` : ''}` }),
        );
      }
      if (c) {
        const pill = h('span', { class: `${NS}-pill ${NS}-${c.kind}` }, `⚠ ${KIND_LABEL[c.kind]}`);
        if (back) {
          pill.style.left = `${Math.max(...ends) + 8}px`;
          pill.style.top = `${a.y - 9}px`;
        } else {
          pill.style.left = `${Math.max(a.x, z.x) + 8}px`;
          pill.style.top = `${(a.y + z.y) / 2 - 9}px`;
        }
        pills.append(pill);
      }
    }
  }

  const onScroll = (): void => clip();
  scroll.addEventListener('scroll', onScroll, { passive: true });
  const ro = typeof ResizeObserver === 'function' ? new ResizeObserver(() => redraw()) : null;
  ro?.observe(scroll);
  ro?.observe(grid);

  return {
    redraw,
    setSelected(id) {
      selected = id;
      redraw();
    },
    hover(id) {
      if (hovered === id) return;
      hovered = id;
      redraw();
    },
    setAll(on) {
      if (all === on) return;
      all = on;
      redraw();
    },
    next,
    reveal,
    destroy() {
      scroll.removeEventListener('scroll', onScroll);
      ro?.disconnect();
      wrap.replaceChildren();
    },
  };
}
