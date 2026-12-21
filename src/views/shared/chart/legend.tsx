import { ToggleButton } from '@fluentui/react-components';
import { useId, type CSSProperties } from 'react';

export interface LegendItem {
  label: string;
  color: string;
  kind?: 'box' | 'outline' | 'line' | 'dashed' | 'dotted';
  group?: string;
  toggle?: { on: boolean; onToggle: () => void; key?: string };
}

function Entries(props: { items: readonly LegendItem[]; className?: string; labelledBy?: string; hidden?: boolean }) {
  return (
    <ul
      className={props.className ? `chart-legend-list ${props.className}` : 'chart-legend-list'}
      aria-labelledby={props.labelledBy}
      hidden={props.hidden}
    >
      {props.items.map((it, i) => {
        const sw = (
          <span
            className={`chart-swatch chart-swatch-${it.kind ?? 'box'}`}
            aria-hidden="true"
            style={{ '--c': it.color } as CSSProperties}
          />
        );
        if (!it.toggle) {
          return (
            <li key={`${i}:${it.label}`}>
              {sw}
              {it.label}
            </li>
          );
        }
        const { on, onToggle, key } = it.toggle;
        return (
          <li key={`${i}:${it.label}`}>
            <ToggleButton
              size="small"
              appearance="subtle"
              className="chart-legend-toggle"
              checked={on}
              data-key={key}
              icon={sw}
              onClick={onToggle}
            >
              {it.label}
            </ToggleButton>
          </li>
        );
      })}
    </ul>
  );
}

function Row(props: { name: string; items: readonly LegendItem[] }) {
  const id = useId();
  return (
    <div className="chart-legend-row">
      {props.name && <span className="chart-legend-group" id={id}>{`${props.name}:`}</span>}
      <Entries items={props.items} labelledBy={props.name ? id : undefined} />
    </div>
  );
}

export function Legend(props: { items: readonly LegendItem[]; hidden?: boolean }) {
  const { items } = props;
  if (!items.some((it) => it.group)) return <Entries items={items} className="chart-legend" hidden={props.hidden} />;
  const groups = new Map<string, LegendItem[]>();
  for (const it of items) groups.set(it.group ?? '', [...(groups.get(it.group ?? '') ?? []), it]);
  return (
    <div className="chart-legend chart-legend-rows" hidden={props.hidden}>
      {[...groups]
        .sort(([a], [b]) => (a === '' ? -1 : b === '' ? 1 : 0))
        .map(([name, list]) => (
          <Row key={name} name={name} items={list} />
        ))}
    </div>
  );
}
