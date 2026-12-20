// Chart images: the Pace panel's own chart code (src/views/sprint/pace/), run without a browser.
// linkedom gives it a `document` for the length of a render; the SVG it draws gets the app's CSS
// (src/styles/) inlined with the theme's colours, since resvg reads no CSS variable; resvg (in
// WebAssembly, so no native binary) turns it into a PNG with the bundled Noto Sans as its only font.
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { parseHTML } from 'linkedom';
import burndownCss from '../../src/styles/burndown.css?raw';
import chartCss from '../../src/styles/chart.css?raw';
import indexCss from '../../src/styles/index.css?raw';
import sprintCss from '../../src/styles/sprint.css?raw';
import type { Overlay } from '../../src/views/sprint/pace/overlays';
import type { PaceChart, PaceContext } from '../../src/views/sprint/pace/types';

export type Theme = 'light' | 'dark';

/** Width of an image in px: default, and the range a request is clamped to. */
export const WIDTH = { default: 900, min: 480, max: 1600 } as const;

const FONT = 'Noto Sans';
/** `font-size` of the root element (index.css), the size of a `rem`. */
const REM = 14;
const PAD = 16;

// ---------------------------------------------------------------------------------------------
// The theme's colours and the chart CSS, read from the app's own sheets.

/** The custom properties declared in the first block of `css` whose selector is `selector`. */
function declarations(css: string, selector: string): Map<string, string> {
  const at = css.indexOf(`${selector} {`);
  const out = new Map<string, string>();
  if (at < 0) return out;
  const body = css.slice(css.indexOf('{', at) + 1, css.indexOf('}', at));
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out.set(m[1] as string, (m[2] as string).trim());
  return out;
}

/** The app's colour variables of `theme`: index.css's `:root`, and its dark overrides. */
export function palette(theme: Theme): Map<string, string> {
  const light = declarations(indexCss, ':root');
  if (theme === 'light') return light;
  return new Map([...light, ...declarations(indexCss, ":root[data-theme='dark']")]);
}

/** A size token of index.css (`--fs-caption: 12px`), in px; the same in both themes. */
function sizeToken(name: string, fallback: number): number {
  const v = Number.parseFloat(palette('light').get(name) ?? '');
  return Number.isFinite(v) ? v : fallback;
}
/** The caption size: chart labels, ticks and legends. */
const CAPTION = sizeToken('--fs-caption', 12);
/** The chip's corner radius (a verdict's label). */
const RADIUS = sizeToken('--radius', 6);

interface Rule {
  selector: string;
  specificity: number;
  order: number;
  decls: [string, string][];
}

/** The style rules of `css`, without `@media` blocks and selectors with a pseudo-class (hover, focus...). */
function parseRules(css: string, base: number): Rule[] {
  let text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  // Drop each @-block with its nested rules.
  for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@')) {
    let i = text.indexOf('{', at);
    let depth = 0;
    for (; i < text.length; i++) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}' && --depth === 0) break;
    }
    text = text.slice(0, at) + text.slice(i + 1);
  }
  const rules: Rule[] = [];
  for (const m of text.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const decls = (m[2] as string)
      .split(';')
      .map((d) => d.split(':'))
      .filter((d) => d.length >= 2)
      .map((d): [string, string] => [(d[0] as string).trim(), d.slice(1).join(':').trim()]);
    for (const raw of (m[1] as string).split(',')) {
      const selector = raw.trim();
      if (selector === '' || selector.includes(':')) continue;
      const classes = (selector.match(/[.[]/g) ?? []).length;
      const types = (selector.match(/(^|[\s>+~])[a-z]/g) ?? []).length;
      rules.push({ selector, specificity: classes * 100 + types, order: base + rules.length, decls });
    }
  }
  return rules;
}

// index.css first: the shared chip (a verdict's label) and the colour each state gives it.
const RULES = [indexCss, chartCss, burndownCss, sprintCss].flatMap((css, i) => parseRules(css, i * 10_000));

/** The SVG properties resvg reads that the chart CSS sets; the others (cursor, transition...) are dropped. */
const PROPS = new Set([
  'fill',
  'fill-opacity',
  'stroke',
  'stroke-width',
  'stroke-dasharray',
  'stroke-opacity',
  'stroke-linejoin',
  'stroke-linecap',
  'opacity',
  'font-size',
  'font-weight',
  'paint-order',
  'text-anchor',
]);

function rgb(hex: string): [number, number, number] | null {
  const m = /^#([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1] as string, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

const hex2 = (n: number): string => Math.round(n).toString(16).padStart(2, '0');

/**
 * A CSS value with the theme's variables (with or without a fallback), `color-mix(… transparent)`,
 * `color-mix` of two colours and `rem` resolved.
 */
export function resolve(value: string, pal: ReadonlyMap<string, string>): string {
  let v = value;
  // Innermost first: `var(--a, var(--b))` resolves `--b`, then `--a` with it as the fallback.
  for (let i = 0; i < 5 && v.includes('var('); i++) {
    v = v.replace(
      /var\((--[\w-]+)(?:\s*,\s*([^()]*))?\)/g,
      (_, name: string, fallback?: string) => pal.get(name) ?? fallback?.trim() ?? '#000000',
    );
  }
  v = v.replace(
    /color-mix\(in srgb,\s*(#[0-9a-f]{6})\s+([\d.]+)%,\s*transparent\)/gi,
    (all, hex: string, pct: string) => {
      const c = rgb(hex);
      return c ? `rgba(${c.join(',')},${Number(pct) / 100})` : all;
    },
  );
  v = v.replace(
    /color-mix\(in srgb,\s*(#[0-9a-f]{6})\s+([\d.]+)%,\s*(#[0-9a-f]{6})\)/gi,
    (all, a: string, pct: string, b: string) => {
      const ca = rgb(a);
      const cb = rgb(b);
      const p = Number(pct) / 100;
      return ca && cb ? `#${ca.map((x, k) => hex2(x * p + (cb[k] as number) * (1 - p))).join('')}` : all;
    },
  );
  return v.replace(/([\d.]+)rem\b/g, (_, n: string) => `${Number(n) * REM}px`);
}

/** `prop: value;` pairs of a style attribute. */
function styleOf(el: Element): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (el.getAttribute('style') ?? '').split(';')) {
    const i = part.indexOf(':');
    if (i > 0) out.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  return out;
}

/**
 * The value of each property as a browser would cascade it on `el`: presentation attribute, then
 * the matching CSS rules by specificity and order, then the element's style attribute.
 */
function cascade(el: Element, pal: ReadonlyMap<string, string>, props: ReadonlySet<string>): Map<string, string> {
  const out = new Map<string, string>();
  for (const p of props) {
    const a = el.getAttribute(p);
    if (a !== null) out.set(p, a);
  }
  const matched = RULES.filter((r) => el.matches(r.selector)).sort(
    (a, b) => a.specificity - b.specificity || a.order - b.order,
  );
  // The custom properties the element's own rules set (a chip's `--chip`), over the theme's.
  const vars = new Map(pal);
  for (const r of matched) {
    for (const [p, v] of r.decls) {
      if (props.has(p)) out.set(p, v);
      else if (p.startsWith('--')) vars.set(p, resolve(v, vars));
    }
  }
  for (const [p, v] of styleOf(el)) if (props.has(p)) out.set(p, v);
  for (const [p, v] of out) out.set(p, resolve(v, vars));
  return out;
}

/** Replaces classes and variables in `svg`'s subtree by resolved style attributes; drops what only a page uses. */
function inline(svg: Element, pal: ReadonlyMap<string, string>): void {
  for (const el of [svg, ...svg.querySelectorAll('*')]) {
    const style = cascade(el, pal, PROPS);
    for (const p of PROPS) el.removeAttribute(p);
    for (const a of ['class', 'style', 'tabindex', 'role', 'aria-label', 'aria-roledescription']) el.removeAttribute(a);
    if (style.size > 0) el.setAttribute('style', [...style].map(([p, v]) => `${p}:${v}`).join(';'));
  }
}

// ---------------------------------------------------------------------------------------------
// The image around the chart: title, notes, legend.

const esc = (s: string): string =>
  s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** About how wide `text` is in Noto Sans at `size` px (its average Latin advance), for layout only. */
const textWidth = (text: string, size: number, bold = false): number => text.length * size * (bold ? 0.57 : 0.55);

/** `text` broken into lines of at most `width` px. */
function wrap(text: string, size: number, width: number): string[] {
  const lines: string[] = [];
  let line = '';
  for (const word of text.split(/\s+/).filter(Boolean)) {
    const next = line ? `${line} ${word}` : word;
    if (line && textWidth(next, size) > width) {
      lines.push(line);
      line = word;
    } else line = next;
  }
  if (line) lines.push(line);
  return lines;
}

/** A piece of a line: the summary card's large numbers, its item links and muted days. */
interface Run {
  text: string;
  big?: boolean;
  color?: string;
}

interface Paragraph {
  text: string;
  /** A verdict's label, drawn as a chip before the text. */
  pill?: { label: string; color: string; fg: string };
  /** Drawn inside the summary card (`.pace-card`), from its runs. */
  card?: boolean;
  runs?: Run[];
  muted?: boolean;
}

/** The runs of a card line: large numbers (`.pace-big`), item names (`.pace-ttf-item`), muted text (`.pace-ttf-days`). */
function runsOf(el: Element, pal: ReadonlyMap<string, string>): Run[] {
  const out: Run[] = [];
  for (const node of el.childNodes) {
    const text = node.textContent ?? '';
    if (node.nodeType !== 1) out.push({ text });
    else {
      const child = node as Element;
      if (child.classList.contains('pace-big')) out.push({ text, big: true });
      else if (child.classList.contains('pace-ttf-item')) out.push({ text, color: resolve('var(--accent)', pal) });
      else if (child.classList.contains('pace-ttf-days')) out.push({ text, color: resolve('var(--muted)', pal) });
      else out.push({ text });
    }
  }
  return out;
}

/** The summary card's lines: its paragraphs, and each entry of its lists. */
function cardLines(card: Element, pal: ReadonlyMap<string, string>): Paragraph[] {
  const out: Paragraph[] = [];
  for (const el of card.children) {
    const lines = el.tagName === 'UL' ? [...el.querySelectorAll('li')] : el.tagName === 'P' ? [el] : [];
    for (const line of lines) {
      out.push({
        text: (line.textContent ?? '').trim(),
        card: true,
        runs: runsOf(line, pal),
        muted: line.classList.contains('sprint-muted'),
      });
    }
  }
  return out;
}

/**
 * A chart's paragraphs (notes, the forecast's sentence, the critical path's verdict, the lines of a
 * summary card) before and after its plot.
 */
function paragraphs(host: Element, pal: ReadonlyMap<string, string>): { before: Paragraph[]; after: Paragraph[] } {
  const before: Paragraph[] = [];
  const after: Paragraph[] = [];
  let seen = false;
  for (const el of host.children) {
    if (el.classList.contains('chart')) seen = true;
    if (el.classList.contains('pace-card')) {
      (seen ? after : before).push(...cardLines(el, pal));
      continue;
    }
    if (el.tagName !== 'P') continue;
    const label = el.querySelector('.pace-verdict-label');
    const para: Paragraph = { text: (el.textContent ?? '').trim() };
    if (label) {
      const bg = cascade(label, pal, new Set(['background', 'color']));
      para.pill = { label: label.textContent ?? '', color: bg.get('background') ?? '', fg: bg.get('color') ?? '' };
      para.text = para.text.slice(para.pill.label.length).trim();
    }
    (seen ? after : before).push(para);
  }
  return { before, after };
}

interface Legend {
  label: string;
  color: string;
  kind: string;
  /** A legend in rows: the row it is in, and the row's name ("Overlays:") on its first entry. */
  row: number;
  group?: string;
}

function legendOf(host: Element, pal: ReadonlyMap<string, string>): Legend[] {
  const rows = [...host.querySelectorAll('.chart-legend-row')];
  return [...host.querySelectorAll('.chart-legend li')].map((li) => {
    const sw = li.querySelector('.chart-swatch');
    const kind = /chart-swatch-(\w+)/.exec(sw?.getAttribute('class') ?? '')?.[1] ?? 'box';
    const rowEl = li.closest('.chart-legend-row');
    const head = rowEl?.querySelector('.chart-legend-group');
    const firstInRow = rowEl?.querySelector('li') === li;
    return {
      label: (li.textContent ?? '').trim(),
      color: resolve(styleOf(sw as Element).get('--c') ?? '', pal),
      kind,
      row: rowEl ? rows.indexOf(rowEl) : 0,
      ...(head && firstInRow ? { group: (head.textContent ?? '').trim() } : {}),
    };
  });
}

function swatch(l: Legend, x: number, y: number): string {
  if (l.kind === 'line' || l.kind === 'dashed' || l.kind === 'dotted') {
    const dash = l.kind === 'dashed' ? ' stroke-dasharray="4 3"' : l.kind === 'dotted' ? ' stroke-dasharray="2 2"' : '';
    return `<line x1="${x}" x2="${x + 15}" y1="${y}" y2="${y}" stroke="${l.color}" stroke-width="2"${dash}/>`;
  }
  if (l.kind === 'outline') {
    return (
      `<rect x="${x + 0.75}" y="${y - 5.25}" width="10.5" height="10.5" rx="2" fill="${l.color}" fill-opacity="0.25" ` +
      `stroke="${l.color}" stroke-width="1.5" stroke-dasharray="3 2"/>`
    );
  }
  return `<rect x="${x}" y="${y - 6}" width="12" height="12" rx="2" fill="${l.color}"/>`;
}

interface Composed {
  svg: string;
  width: number;
  height: number;
}

/** The x offset of `el`'s coordinates in its SVG: the sum of its ancestors' `translate`s. */
function offsetX(el: Element, svg: Element): number {
  let x = 0;
  for (let p = el.parentElement; p && p !== svg; p = p.parentElement) {
    x += Number(/translate\(\s*([-\d.]+)/.exec(p.getAttribute('transform') ?? '')?.[1] ?? 0);
  }
  return x;
}

/**
 * How far the plot's labels reach past the left and right edges of its SVG (in a page, they show
 * in the container's padding: the SVG lets them overflow), from their estimated widths.
 */
function overflow(host: Element): { left: number; right: number } {
  const svg = host.querySelector('svg');
  if (!svg) return { left: 0, right: 0 };
  const width = Number(svg.getAttribute('width') ?? 0);
  let left = 0;
  let right = 0;
  for (const t of svg.querySelectorAll('text')) {
    const x = offsetX(t, svg) + Number(t.getAttribute('x') ?? 0);
    const w = textWidth(t.textContent ?? '', CAPTION);
    const anchor = t.getAttribute('text-anchor') ?? 'start';
    const x0 = anchor === 'end' ? x - w : anchor === 'middle' ? x - w / 2 : x;
    left = Math.max(left, -x0);
    right = Math.max(right, x0 + w - width);
  }
  return { left: Math.ceil(left), right: Math.ceil(right) };
}

/** The image: title and subtitle, paragraphs before, legend, the plot (`shift` px right), paragraphs after. */
function compose(
  host: Element,
  title: string,
  subtitle: string,
  width: number,
  shift: number,
  pal: ReadonlyMap<string, string>,
): Composed {
  const fg = resolve('var(--fg)', pal);
  const muted = resolve('var(--muted)', pal);
  const inner = width - 2 * PAD;
  const parts: string[] = [];
  let y = PAD + 15;
  parts.push(`<text x="${PAD}" y="${y}" font-size="15" font-weight="700" fill="${fg}">${esc(title)}</text>`);
  y += 18;
  parts.push(`<text x="${PAD}" y="${y}" font-size="11" fill="${muted}">${esc(subtitle)}</text>`);
  y += 10;
  const { before, after } = paragraphs(host, pal);
  const para = (p: Paragraph): void => {
    const size = 12;
    let indent = 0;
    if (p.pill) {
      const w = textWidth(p.pill.label, size, true) + 14;
      parts.push(`<rect x="${PAD}" y="${y + 4}" width="${w}" height="18" rx="${RADIUS}" fill="${p.pill.color}"/>`);
      parts.push(
        `<text x="${PAD + 7}" y="${y + 17}" font-size="${size}" font-weight="700" fill="${p.pill.fg}">${esc(p.pill.label)}</text>`,
      );
      indent = w + 6;
    }
    wrap(p.text, size, inner - indent).forEach((line, i) => {
      y += i === 0 ? 17 : 16;
      parts.push(
        `<text x="${PAD + (i === 0 ? indent : 0)}" y="${y}" font-size="${size}" fill="${fg}">${esc(line)}</text>`,
      );
    });
    y += 5;
  };
  // The summary card: a box around its lines, which are drawn from their runs (large numbers, links).
  const CARD = 12;
  let card: { at: number; top: number } | null = null;
  const closeCard = (): void => {
    if (!card) return;
    y += 8;
    parts.splice(
      card.at,
      0,
      `<rect x="${PAD + 0.5}" y="${card.top + 0.5}" width="${inner - 1}" height="${y - card.top - 1}" rx="4" ` +
        `fill="${resolve('var(--bg-alt)', pal)}" stroke="${resolve('var(--line)', pal)}"/>`,
    );
    card = null;
  };
  const cardLine = (p: Paragraph): void => {
    if (!card) {
      y += 10;
      card = { at: parts.length, top: y };
      y += 2;
    }
    const size = p.muted ? 11 : 12;
    const big = 22;
    const width = inner - 2 * CARD;
    // Words with their run's look, wrapped greedily.
    // The bundled font is cut down to Latin characters: no arrow ("9 → 6").
    const words = (p.runs ?? [{ text: p.text }]).flatMap((r) =>
      r.text
        .replace(/→/g, 'to')
        .split(/(\s+)/)
        .filter((w) => w !== '')
        .map((w) => ({ ...r, text: w })),
    );
    const lines: Run[][] = [[]];
    let x = 0;
    for (const w of words) {
      const ww = textWidth(w.text, w.big ? big : size, w.big);
      const line = lines[lines.length - 1] as Run[];
      if (/^\s+$/.test(w.text)) {
        if (line.length > 0) {
          line.push(w);
          x += ww;
        }
        continue;
      }
      if (line.length > 0 && x + ww > width) {
        lines.push([w]);
        x = ww;
      } else {
        line.push(w);
        x += ww;
      }
    }
    for (const line of lines) {
      const tall = line.some((r) => r.big);
      y += tall ? 28 : size + 5;
      const spans = line
        .map((r) => {
          const fill = r.color ?? (p.muted ? muted : fg);
          const look = r.big ? ` font-size="${big}" font-weight="700"` : '';
          return `<tspan fill="${fill}"${look}>${esc(r.text)}</tspan>`;
        })
        .join('');
      parts.push(`<text x="${PAD + CARD}" y="${y}" font-size="${size}" xml:space="preserve">${spans}</text>`);
    }
    y += 4;
  };
  const block = (list: readonly Paragraph[]): void => {
    for (const p of list) {
      if (p.card) cardLine(p);
      else {
        closeCard();
        para(p);
      }
    }
    closeCard();
  };
  block(before);
  const legend = legendOf(host, pal);
  if (legend.length > 0) {
    const size = CAPTION;
    let x = PAD;
    y += 16;
    let row = legend[0]?.row ?? 0;
    for (const l of legend) {
      if (l.row !== row) {
        row = l.row;
        x = PAD;
        y += 17;
      }
      if (l.group) {
        parts.push(
          `<text x="${x}" y="${y}" font-size="${size}" font-weight="700" fill="${muted}">${esc(l.group)}</text>`,
        );
        x += textWidth(l.group, size, true) + 8;
      }
      const w = 18 + textWidth(l.label, size) + 16;
      if (x > PAD && x + w > width - PAD) {
        x = PAD;
        y += 17;
      }
      parts.push(swatch(l, x, y - 4));
      parts.push(`<text x="${x + 18}" y="${y}" font-size="${size}" fill="${muted}">${esc(l.label)}</text>`);
      x += w;
    }
    y += 6;
  }
  const plot = host.querySelector('svg');
  if (plot) {
    inline(plot, pal);
    const h = Number(plot.getAttribute('height') ?? 0);
    const rootStyle = plot.getAttribute('style') ?? '';
    parts.push(`<g transform="translate(${PAD + shift},${y})" style="${rootStyle}">${plot.innerHTML}</g>`);
    y += h;
  }
  block(after);
  const height = Math.ceil(y + PAD);
  const bg = resolve('var(--surface)', pal);
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" ` +
    `font-family="${FONT}" font-size="${CAPTION}"><rect width="${width}" height="${height}" fill="${bg}"/>${parts.join('')}</svg>`;
  return { svg, width, height };
}

// ---------------------------------------------------------------------------------------------
// Running the chart code, and the PNG.

const here = dirname(fileURLToPath(import.meta.url));

/** resvg's WebAssembly: next to the bundle (dist/), else (tests) in node_modules. */
async function wasm(): Promise<Buffer> {
  try {
    return await readFile(join(here, 'resvg.wasm'));
  } catch {
    return readFile(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'));
  }
}

let ready: Promise<Uint8Array[]> | null = null;
/** Loads resvg and the fonts once. */
function init(): Promise<Uint8Array[]> {
  ready ??= (async () => {
    await initWasm(await wasm());
    // fonts/ is next to dist/ in the package, and next to src/ in the repository.
    return Promise.all(
      ['NotoSans-Regular.ttf', 'NotoSans-Bold.ttf'].map((f) => readFile(join(here, '..', 'fonts', f))),
    );
  })();
  return ready;
}

export interface ChartJob {
  chart: PaceChart;
  /** The chart's context, as the Sprint view would give it (its history answers already loaded or loading). */
  ctx: PaceContext;
  /** The burndown's "Working days only". */
  workingOnly: boolean;
  /** The burndown's overlays drawn (none by default, as in the app). */
  overlays?: readonly Overlay[];
  /** Under the title: project and sprint. */
  subtitle: string;
}

export interface Png {
  data: Uint8Array;
  width: number;
  height: number;
}

/** Draws each chart into the SVG of its image, in a linkedom document set as `document` for this call only. */
async function draw(jobs: readonly ChartJob[], width: number, theme: Theme): Promise<Composed[]> {
  const { document } = parseHTML('<!doctype html><html><body></body></html>');
  const g = globalThis as { document?: unknown };
  const had = 'document' in g;
  const saved = g.document;
  g.document = document;
  try {
    const out: Composed[] = [];
    for (const job of jobs) {
      /** Draws the chart `plot` px wide into a new host; resolves once its history answers are in. */
      const once = async (plot: number): Promise<{ host: HTMLElement; view: { destroy(): void } }> => {
        const host = document.createElement('div');
        document.body.append(host);
        const pending: Promise<unknown>[] = [];
        const ctx: PaceContext = {
          ...job.ctx,
          history: (req) => {
            const answer = job.ctx.history(req);
            pending.push(answer);
            return answer;
          },
          headless: { width: plot, workingOnly: job.workingOnly, overlays: job.overlays },
        };
        const view = job.chart.render(host as unknown as HTMLElement, ctx);
        // Let the chart's `then` on its history answer run.
        await Promise.allSettled(pending);
        await new Promise((r) => setImmediate(r));
        return { host: host as unknown as HTMLElement, view };
      };
      const full = width - 2 * PAD;
      let drawn = await once(full);
      // Labels past the plot's edges (a long axis unit): draw it again narrower, moved right.
      const over = overflow(drawn.host);
      if (over.left + over.right > 0) {
        drawn.view.destroy();
        drawn.host.remove();
        drawn = await once(full - over.left - over.right);
      }
      out.push(compose(drawn.host, job.chart.title, job.subtitle, width, over.left, palette(theme)));
      drawn.view.destroy();
      drawn.host.remove();
    }
    return out;
  } finally {
    if (had) g.document = saved;
    else delete g.document;
  }
}

let queue: Promise<unknown> = Promise.resolve();

/** PNG images of the charts, `width` px wide (clamped to WIDTH), in `theme`. One render at a time. */
export function renderCharts(jobs: readonly ChartJob[], width: number, theme: Theme): Promise<Png[]> {
  const w = Math.round(Math.min(WIDTH.max, Math.max(WIDTH.min, width)));
  const run = queue.then(async () => {
    const fonts = await init();
    const svgs = await draw(jobs, w, theme);
    return svgs.map((c) => {
      const resvg = new Resvg(c.svg, {
        fitTo: { mode: 'original' },
        font: { fontBuffers: fonts, defaultFontFamily: FONT, sansSerifFamily: FONT },
      });
      const img = resvg.render();
      const png = { data: img.asPng(), width: img.width, height: img.height };
      img.free();
      resvg.free();
      return png;
    });
  });
  queue = run.catch(() => undefined);
  return run;
}
