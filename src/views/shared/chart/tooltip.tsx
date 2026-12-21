import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  type SVGProps,
} from 'react';
import { placeTip } from './layout';

export interface Tip {
  title?: string;
  rows: readonly { label: string; value: string; color?: string }[];
}

interface BindOptions {
  /** A click, or Enter / Space on the focused mark. Makes the mark a button. */
  onActivate?: () => void;
  /** The mark's accessible text; default is derived from the tip. */
  label?: string;
}

/** The text a screen reader gets for a mark: `Title: label value, label value`. */
function tipText(tip: Tip): string {
  const rows = tip.rows.map((r) => `${r.label} ${r.value}`).join(', ');
  return tip.title ? `${tip.title}: ${rows}` : rows;
}

/** The chart's tooltip, shared by its marks; the chart frame gives it to them (`Plot.tip`). */
export interface TipApi {
  show(tip: Tip, anchor: { x: number; y: number }): void;
  hide(): void;
  stage: RefObject<HTMLElement | null>;
}

type Shown = { tip: Tip; anchor: { x: number; y: number } } | null;

/** What the tooltip shows, outside React state: showing a tip redraws only the box. */
function tipStore() {
  let shown: Shown = null;
  const listeners = new Set<() => void>();
  return {
    get: (): Shown => shown,
    set(next: Shown): void {
      shown = next;
      for (const l of [...listeners]) l();
    },
    subscribe(l: () => void): () => void {
      listeners.add(l);
      return () => listeners.delete(l);
    },
  };
}

type TipStore = ReturnType<typeof tipStore>;

/** A stable `TipApi` for `stage`, and the box that shows it. */
export function useTooltip(stage: RefObject<HTMLElement | null>): { api: TipApi; box: ReactElement } {
  const [store] = useState(tipStore);
  const api = useMemo<TipApi>(
    () => ({ show: (tip, anchor) => store.set({ tip, anchor }), hide: () => store.set(null), stage }),
    [store, stage],
  );
  return { api, box: <TooltipBox store={store} stage={stage} /> };
}

function TooltipBox({ store, stage }: { store: TipStore; stage: RefObject<HTMLElement | null> }) {
  const shown = useSyncExternalStore(store.subscribe, store.get, store.get);
  const box = useRef<HTMLDivElement>(null);
  // Placed once drawn: its size is the browser's.
  useLayoutEffect(() => {
    const el = box.current;
    const host = stage.current;
    if (!shown || !el || !host) return;
    const pos = placeTip(
      shown.anchor,
      { width: el.offsetWidth, height: el.offsetHeight },
      { width: host.clientWidth, height: host.clientHeight },
    );
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
  }, [shown, stage]);
  const tip = shown?.tip;
  return (
    <div className="chart-tip" aria-hidden="true" hidden={!shown} ref={box}>
      {tip?.title && <div className="chart-tip-title">{tip.title}</div>}
      {tip?.rows.map((r, i) => (
        <div className="chart-tip-row" key={i}>
          <span className="chart-tip-swatch" hidden={!r.color} style={r.color ? { background: r.color } : undefined} />
          <span className="chart-tip-label">{r.label}</span>
          <span className="chart-tip-value">{r.value}</span>
        </div>
      ))}
    </div>
  );
}

/**
 * The props that make an SVG mark focusable and show `tip` on hover and focus (Escape or leaving
 * hides it); with `onActivate`, a button (click, Enter, Space). Rendered to a string (an image),
 * only the attributes remain.
 */
export function tipProps(api: TipApi, tip: Tip, opts: BindOptions = {}): Omit<SVGProps<SVGElement>, 'ref'> {
  const at = (e: PointerEvent): { x: number; y: number } => {
    const r = api.stage.current?.getBoundingClientRect();
    return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) };
  };
  const { onActivate } = opts;
  return {
    tabIndex: 0,
    role: onActivate ? 'button' : 'img',
    'aria-label': opts.label ?? tipText(tip),
    onPointerEnter: (e) => api.show(tip, at(e)),
    onPointerMove: (e) => api.show(tip, at(e)),
    onPointerLeave: api.hide,
    onFocus: (e: FocusEvent) => {
      const r = e.currentTarget.getBoundingClientRect();
      const b = api.stage.current?.getBoundingClientRect();
      api.show(tip, { x: r.left - (b?.left ?? 0) + r.width / 2, y: r.top - (b?.top ?? 0) });
    },
    onBlur: api.hide,
    onKeyDown: (e: KeyboardEvent) => {
      if (e.key === 'Escape') api.hide();
      else if (onActivate && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        onActivate();
      }
    },
    onClick: onActivate,
  };
}
