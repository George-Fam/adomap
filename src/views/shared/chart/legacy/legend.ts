import { h, uid } from '../../dom';

export interface LegendItem {
  label: string;
  /** A CSS colour (`var(--…)`). */
  color: string;
  /** How the swatch looks: a filled box (default), an outlined translucent box, a line, a dashed or a dotted line. */
  kind?: 'box' | 'outline' | 'line' | 'dashed' | 'dotted';
  /**
   * The row it goes in, named before its entries ("Overlays"). Items without a group share the first
   * row. When no item has one, the legend is a single row.
   */
  group?: string;
  /**
   * Makes the entry a button that shows or hides what it names: `on` is its state, `onToggle` runs when it
   * is pressed. The button carries `data-key` when given, so a page that redraws can focus it again.
   */
  toggle?: { on: boolean; onToggle: () => void; key?: string };
}

function entries(items: readonly LegendItem[]): HTMLElement {
  const list = h('ul', { class: 'chart-legend-list' });
  for (const it of items) {
    const sw = h('span', { class: `chart-swatch chart-swatch-${it.kind ?? 'box'}`, 'aria-hidden': 'true' });
    sw.style.setProperty('--c', it.color);
    if (!it.toggle) {
      list.append(h('li', {}, sw, it.label));
      continue;
    }
    const { on, onToggle, key } = it.toggle;
    const button = h(
      'button',
      { type: 'button', class: 'chart-legend-toggle', 'aria-pressed': String(on), ...(key ? { 'data-key': key } : {}) },
      sw,
      it.label,
    );
    button.addEventListener('click', onToggle);
    list.append(h('li', {}, button));
  }
  return list;
}

/**
 * A legend: one swatch and label per item, in lists so a screen reader counts the entries. With
 * groups, one row per group (in the order they first appear), each led by its name: a crowded legend
 * reads in rows instead of shrinking.
 */
export function legend(items: readonly LegendItem[]): HTMLElement {
  if (!items.some((it) => it.group)) {
    const list = entries(items);
    list.classList.add('chart-legend');
    return list;
  }
  const groups = new Map<string, LegendItem[]>();
  for (const it of items) groups.set(it.group ?? '', [...(groups.get(it.group ?? '') ?? []), it]);
  const key = h('div', { class: 'chart-legend chart-legend-rows' });
  for (const [name, list] of [...groups].sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : 0))) {
    const row = h('div', { class: 'chart-legend-row' });
    const ul = entries(list);
    if (name) {
      const id = uid('chart-legend');
      row.append(h('span', { class: 'chart-legend-group', id }, `${name}:`));
      ul.setAttribute('aria-labelledby', id);
    }
    row.append(ul);
    key.append(row);
  }
  return key;
}
