import { useState } from 'preact/hooks';
import { uid } from '../dom';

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
   * is pressed. The button carries `data-key` when given.
   */
  toggle?: { on: boolean; onToggle: () => void; key?: string };
}

function Entries(props: { items: readonly LegendItem[]; class?: string; labelledBy?: string; hidden?: boolean }) {
  return (
    <ul
      class={props.class ? `chart-legend-list ${props.class}` : 'chart-legend-list'}
      aria-labelledby={props.labelledBy}
      hidden={props.hidden}
    >
      {props.items.map((it) => {
        const sw = (
          <span
            class={`chart-swatch chart-swatch-${it.kind ?? 'box'}`}
            aria-hidden="true"
            style={{ '--c': it.color }}
          />
        );
        if (!it.toggle) {
          return (
            <li>
              {sw}
              {it.label}
            </li>
          );
        }
        const { on, onToggle, key } = it.toggle;
        return (
          <li>
            <button type="button" class="chart-legend-toggle" aria-pressed={on} data-key={key} onClick={onToggle}>
              {sw}
              {it.label}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Row(props: { name: string; items: readonly LegendItem[] }) {
  // Unique in the page: each chart is its own Preact root, where `useId` starts again.
  const [id] = useState(() => uid('chart-legend'));
  return (
    <div class="chart-legend-row">
      {props.name && <span class="chart-legend-group" id={id}>{`${props.name}:`}</span>}
      <Entries items={props.items} labelledBy={props.name ? id : undefined} />
    </div>
  );
}

/**
 * A legend: one swatch and label per item, in lists so a screen reader counts the entries. With
 * groups, one row per group (in the order they first appear), each led by its name.
 */
export function Legend(props: { items: readonly LegendItem[]; hidden?: boolean }) {
  const { items } = props;
  if (!items.some((it) => it.group)) return <Entries items={items} class="chart-legend" hidden={props.hidden} />;
  const groups = new Map<string, LegendItem[]>();
  for (const it of items) groups.set(it.group ?? '', [...(groups.get(it.group ?? '') ?? []), it]);
  return (
    <div class="chart-legend chart-legend-rows" hidden={props.hidden}>
      {[...groups]
        .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : 0))
        .map(([name, list]) => (
          <Row key={name} name={name} items={list} />
        ))}
    </div>
  );
}
