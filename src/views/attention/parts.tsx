import { DataGridCell, Tooltip } from '@fluentui/react-components';
import type { ReactNode } from 'react';

export interface Part {
  text: string;
  // What the hover text says instead, when it says more.
  full?: string;
}

const GAP = ' · ';
const PLUS_PX = 34;

let canvas: CanvasRenderingContext2D | null = null;
let family: string | null = null;
// Matches `.att-parts` in attention.css. Measured without layout, so drawing rows while scrolling stays cheap.
function widthOf(text: string, bold: boolean): number {
  canvas ??= document.createElement('canvas').getContext('2d');
  if (!canvas) return 0;
  family ??= getComputedStyle(document.body).fontFamily;
  canvas.font = `${bold ? 600 : 400} 13px ${family}`;
  return canvas.measureText(text).width;
}

function fitting(list: readonly Part[], bold: boolean, px: number): { shown: number; cut: boolean } {
  let used = widthOf(list[0]?.text ?? '', bold);
  const cut = used + (list.length > 1 ? PLUS_PX : 0) > px;
  let shown = 1;
  while (!cut && shown < list.length) {
    used += widthOf(GAP + (list[shown]?.text ?? ''), false);
    if (used + (shown < list.length - 1 ? PLUS_PX : 0) > px) break;
    shown += 1;
  }
  return { shown, cut };
}

// The hover text also shows when the arrow keys reach the cell. The cell itself must say it to a screen reader.
export function TipCell({ tip, children }: { tip: readonly string[]; children: ReactNode }) {
  return (
    <Tooltip content={{ children: tip.join('\n'), className: 'att-tip' }} relationship="inaccessible">
      <DataGridCell className="att-cell">{children}</DataGridCell>
    </Tooltip>
  );
}

// The first part, then as many others as fit on the line. What is left out is in the hover text, and a
// screen reader gets the full text with the cell.
export function PartsCell({ list, warn, px }: { list: readonly Part[]; warn: boolean; px: number }) {
  const { shown, cut } = fitting(list, warn, px);
  const [main, ...others] = list.slice(0, shown);
  const line = (
    <>
      <span className={warn ? 'att-main is-warn' : 'att-main'}>{main?.text}</span>
      {others.map((p) => (
        <span key={p.text} className="att-other">
          {GAP + p.text}
        </span>
      ))}
      {shown < list.length && <span className="att-plus">{`+${list.length - shown}`}</span>}
    </>
  );
  if (!cut && shown === list.length && list.every((p) => p.full === undefined))
    return (
      <DataGridCell className="att-cell">
        <span className="att-parts">{line}</span>
      </DataGridCell>
    );
  const full = list.map((p) => p.full ?? p.text);
  return (
    <TipCell tip={full}>
      <span className="att-parts" aria-hidden>
        {line}
      </span>
      <span className="sr-only">{full.join('. ')}</span>
    </TipCell>
  );
}
