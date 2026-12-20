// The image of `get_cycle_time`: a summary card, rendered directly to SVG from its data.
// The app shows no cycle time view; this card exists for the MCP server's image only.
import {
  CYCLE_WINDOW,
  OUTLIERS_LEAD,
  cycleUnit,
  headlineParts,
  missingFields,
  timeToFinish,
  tooFewText,
  trendText,
  type FinishedItem,
} from '../../src/domain/pace/cycleTime';
import type { PaceInput } from '../../src/domain/pace/input';
import { plural } from '../../src/domain/pace/stats';
import { PAD, esc, palette, resolve, svgDocument, svgHeader, textWidth, type Composed, type Theme } from './render';

const CARD = 12;

interface Run {
  text: string;
  big?: boolean;
  color?: string;
}

interface CardLine {
  runs: Run[];
  muted?: boolean;
}

/** " 2 finished items without usable dates left out.", or '' for none. */
function skipped(n: number): string {
  return n === 0 ? '' : ` ${plural(n, 'finished item')} without usable dates left out.`;
}

function buildLines(input: PaceInput, accent: string, muted: string): CardLine[] {
  const missing = missingFields(input.profile, true);
  if (missing.length > 0) {
    return [{ runs: [{ text: `Cycle time needs ${missing.join(' and ')}; this profile has none.` }] }];
  }
  const t = timeToFinish(input);
  const unit = cycleUnit(input.calendar);
  if (t.finished.length === 0) {
    return [
      {
        runs: [
          {
            text:
              `No finished items with an activated and a closed date in the last ${CYCLE_WINDOW} sprints.` +
              skipped(t.skippedFinished),
          },
        ],
      },
    ];
  }
  const list = (items: readonly FinishedItem[]): CardLine[] =>
    items.map((f) => ({
      runs: [
        { text: `#${f.item.id} ${f.item.title}`, color: accent },
        { text: ` (${plural(f.days, unit)})`, color: muted },
      ],
    }));
  const lines: CardLine[] = [];
  const head = headlineParts(t, unit);
  if (head) {
    lines.push({ runs: head.map((part) => (part.big ? { text: part.text, big: true } : { text: part.text })) });
  } else {
    lines.push({ runs: [{ text: tooFewText(t.finished.length) }] }, ...list(t.finished));
  }
  if (t.trend) lines.push({ runs: [{ text: trendText(t.trend, t.sprints) }] });
  if (t.outliers.length > 0) lines.push({ runs: [{ text: OUTLIERS_LEAD }] }, ...list(t.outliers));
  const range = t.from === t.to ? t.from : `${t.from} to ${t.to}`;
  lines.push({
    muted: true,
    runs: [
      {
        text: `${plural(t.finished.length, 'finished item')}, ${range}, from activated to closed, in ${unit}s.${skipped(t.skippedFinished)}`,
      },
    ],
  });
  return lines;
}

export function cycleCardSvg(input: PaceInput, subtitle: string, width: number, theme: Theme): Composed {
  const pal = palette(theme);
  const inner = width - 2 * PAD;
  const header = svgHeader('Time to finish', subtitle, pal);
  const { parts, fg, muted } = header;
  const accent = resolve('var(--accent)', pal);
  let y = header.y + 10;
  const cardAt = parts.length;
  const cardTop = y;
  y += 2;
  const maxWidth = inner - 2 * CARD;
  for (const cardLine of buildLines(input, accent, muted)) {
    const size = cardLine.muted ? 11 : 12;
    const big = 22;
    // Words with their run's look, wrapped greedily.
    // The bundled font is cut down to Latin characters: no arrow ("9 → 6").
    const words = cardLine.runs.flatMap((r) =>
      r.text
        .replace(/→/g, 'to')
        .split(/(\s+)/)
        .filter((w) => w !== '')
        .map((w) => ({ ...r, text: w })),
    );
    const wrapped: Run[][] = [[]];
    let x = 0;
    for (const w of words) {
      const ww = textWidth(w.text, w.big ? big : size, w.big);
      const line = wrapped[wrapped.length - 1] as Run[];
      if (/^\s+$/.test(w.text)) {
        if (line.length > 0) {
          line.push(w);
          x += ww;
        }
        continue;
      }
      if (line.length > 0 && x + ww > maxWidth) {
        wrapped.push([w]);
        x = ww;
      } else {
        line.push(w);
        x += ww;
      }
    }
    for (const line of wrapped) {
      const tall = line.some((r) => r.big);
      y += tall ? 28 : size + 5;
      const spans = line
        .map((r) => {
          const fill = r.color ?? (cardLine.muted ? muted : fg);
          const look = r.big ? ` font-size="${big}" font-weight="700"` : '';
          return `<tspan fill="${fill}"${look}>${esc(r.text)}</tspan>`;
        })
        .join('');
      parts.push(`<text x="${PAD + CARD}" y="${y}" font-size="${size}" xml:space="preserve">${spans}</text>`);
    }
    y += 4;
  }
  y += 8;
  parts.splice(
    cardAt,
    0,
    `<rect x="${PAD + 0.5}" y="${cardTop + 0.5}" width="${inner - 1}" height="${y - cardTop - 1}" rx="4" ` +
      `fill="${resolve('var(--bg-alt)', pal)}" stroke="${resolve('var(--line)', pal)}"/>`,
  );
  return svgDocument(parts, width, y, pal);
}
