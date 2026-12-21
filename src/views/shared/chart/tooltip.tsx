import type { RefObject, VNode } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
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

/** A stable `TipApi` for `stage`, and the box that shows it (its own state: showing a tip redraws only the box). */
export function useTooltip(stage: RefObject<HTMLElement | null>): { api: TipApi; box: VNode } {
  const set = useRef<((s: Shown) => void) | null>(null);
  const api = useRef<TipApi>({
    show: (tip, anchor) => set.current?.({ tip, anchor }),
    hide: () => set.current?.(null),
    stage,
  }).current;
  return { api, box: <TooltipBox bind={set} stage={stage} /> };
}

function TooltipBox(props: { bind: { current: ((s: Shown) => void) | null }; stage: RefObject<HTMLElement | null> }) {
  const [shown, setShown] = useState<Shown>(null);
  props.bind.current = setShown;
  const box = useRef<HTMLDivElement>(null);
  // Placed once drawn: its size is the browser's.
  useLayoutEffect(() => {
    const el = box.current;
    const stage = props.stage.current;
    if (!shown || !el || !stage) return;
    const pos = placeTip(
      shown.anchor,
      { width: el.offsetWidth, height: el.offsetHeight },
      { width: stage.clientWidth, height: stage.clientHeight },
    );
    el.style.left = `${pos.left}px`;
    el.style.top = `${pos.top}px`;
  }, [shown]);
  const tip = shown?.tip;
  return (
    <div class="chart-tip" aria-hidden="true" hidden={!shown} ref={box}>
      {tip?.title && <div class="chart-tip-title">{tip.title}</div>}
      {tip?.rows.map((r) => (
        <div class="chart-tip-row">
          <span class="chart-tip-swatch" hidden={!r.color} style={r.color ? { background: r.color } : undefined} />
          <span class="chart-tip-label">{r.label}</span>
          <span class="chart-tip-value">{r.value}</span>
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
export function tipProps(api: TipApi, tip: Tip, opts: BindOptions = {}): Record<string, unknown> {
  const base = {
    tabindex: 0,
    role: opts.onActivate ? 'button' : 'img',
    'aria-label': opts.label ?? tipText(tip),
  };
  const at = (e: PointerEvent): { x: number; y: number } => {
    const r = api.stage.current?.getBoundingClientRect();
    return { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) };
  };
  const { onActivate } = opts;
  return {
    ...base,
    onPointerEnter: (e: PointerEvent) => api.show(tip, at(e)),
    onPointerMove: (e: PointerEvent) => api.show(tip, at(e)),
    onPointerLeave: api.hide,
    onFocus: (e: FocusEvent) => {
      const r = (e.currentTarget as Element).getBoundingClientRect();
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
