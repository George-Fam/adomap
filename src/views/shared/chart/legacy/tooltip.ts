import { h } from '../../dom';
import { placeTip } from '../layout';

export interface Tip {
  title?: string;
  rows: readonly { label: string; value: string; color?: string }[];
}

export interface BindOptions {
  /** A click, or Enter / Space on the focused mark. Makes the mark a button. */
  onActivate?: () => void;
  /** The mark's accessible text; default is derived from the tip. */
  label?: string;
}

export interface Tooltip {
  /** Make `el` focusable and show `tip` on hover and focus; Escape or leaving hides it. */
  bind(el: SVGElement, tip: Tip, opts?: BindOptions): void;
  hide(): void;
}

/** The text a screen reader gets for a mark: `Title: label value, label value`. */
export function tipText(tip: Tip): string {
  const rows = tip.rows.map((r) => `${r.label} ${r.value}`).join(', ');
  return tip.title ? `${tip.title}: ${rows}` : rows;
}

/**
 * The chart's tooltip, drawn in `stage` (a `position: relative` box around the SVG), shared by all
 * marks. Same look as the app's menus. Pointer and keyboard (focus) both open it.
 */
export function createTooltip(stage: HTMLElement): Tooltip {
  const box = h('div', { class: 'chart-tip', 'aria-hidden': 'true', hidden: true });
  stage.append(box);

  function show(tip: Tip, anchor: { x: number; y: number }): void {
    box.replaceChildren();
    if (tip.title) box.append(h('div', { class: 'chart-tip-title' }, tip.title));
    for (const r of tip.rows) {
      const sw = h('span', { class: 'chart-tip-swatch' });
      if (r.color) sw.style.background = r.color;
      else sw.hidden = true;
      box.append(
        h(
          'div',
          { class: 'chart-tip-row' },
          sw,
          h('span', { class: 'chart-tip-label' }, r.label),
          h('span', { class: 'chart-tip-value' }, r.value),
        ),
      );
    }
    box.hidden = false;
    const pos = placeTip(
      anchor,
      { width: box.offsetWidth, height: box.offsetHeight },
      { width: stage.clientWidth, height: stage.clientHeight },
    );
    box.style.left = `${pos.left}px`;
    box.style.top = `${pos.top}px`;
  }

  const hide = (): void => {
    box.hidden = true;
  };

  return {
    hide,
    bind(el, tip, opts = {}) {
      el.setAttribute('tabindex', '0');
      el.setAttribute('role', opts.onActivate ? 'button' : 'img');
      el.setAttribute('aria-label', opts.label ?? tipText(tip));
      const at = (e: PointerEvent): { x: number; y: number } => {
        const r = stage.getBoundingClientRect();
        return { x: e.clientX - r.left, y: e.clientY - r.top };
      };
      el.addEventListener('pointerenter', (e) => show(tip, at(e)));
      el.addEventListener('pointermove', (e) => show(tip, at(e)));
      el.addEventListener('pointerleave', hide);
      el.addEventListener('focus', () => {
        const r = el.getBoundingClientRect();
        const b = stage.getBoundingClientRect();
        show(tip, { x: r.left - b.left + r.width / 2, y: r.top - b.top });
      });
      el.addEventListener('blur', hide);
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') hide();
        else if (opts.onActivate && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault();
          opts.onActivate();
        }
      });
      if (opts.onActivate) el.addEventListener('click', opts.onActivate);
    },
  };
}
