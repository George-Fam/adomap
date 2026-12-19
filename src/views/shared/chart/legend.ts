import { h } from '../dom';

export interface LegendItem {
  label: string;
  /** A CSS colour (`var(--…)`). */
  color: string;
  /** How the swatch looks: a filled box (default), an outlined translucent box, a line, a dashed or a dotted line. */
  kind?: 'box' | 'outline' | 'line' | 'dashed' | 'dotted';
}

/** A legend: one swatch and label per item. A list, so a screen reader counts the entries. */
export function legend(items: readonly LegendItem[]): HTMLElement {
  const list = h('ul', { class: 'chart-legend' });
  for (const it of items) {
    const sw = h('span', { class: `chart-swatch chart-swatch-${it.kind ?? 'box'}`, 'aria-hidden': 'true' });
    sw.style.setProperty('--c', it.color);
    list.append(h('li', {}, sw, it.label));
  }
  return list;
}
