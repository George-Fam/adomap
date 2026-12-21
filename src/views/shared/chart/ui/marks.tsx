/** Marks as components: bar and reference lines. Colours are CSS values (`var(--…)`). */
import type { Bar } from '../layout';

type Extra = Record<string, unknown> & { class?: string };

/** One bar's rectangle (see `barsLayout`); `rest` adds classes, a tooltip's props... */
export function BarRect({ bar: b, fill, class: cls, ...rest }: { bar: Bar; fill: string } & Extra) {
  return (
    <rect
      class={cls ? `chart-bar ${cls}` : 'chart-bar'}
      x={b.x}
      y={b.y}
      width={b.width}
      height={Math.max(0, b.height)}
      rx={Math.min(2, b.width / 2)}
      fill={fill}
      {...rest}
    />
  );
}

/** A horizontal reference line at pixel `y`, `width` px long, labelled above its right end when `label` is given. */
export function RefLine(props: { y: number; width: number; label?: string; color: string; dashed?: boolean }) {
  return (
    <g class="chart-ref">
      <line
        class={props.dashed === false ? 'chart-ref-line' : 'chart-ref-line chart-dashed'}
        x1={0}
        x2={props.width}
        y1={props.y}
        y2={props.y}
        stroke={props.color}
      />
      {props.label && (
        <text class="chart-ref-label" x={props.width} y={props.y - 5} text-anchor="end" fill={props.color}>
          {props.label}
        </text>
      )}
    </g>
  );
}
