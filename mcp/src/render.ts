// Rasterises the chart SVGs with resvg-wasm (no native binary).
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import { parseHTML } from 'linkedom';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  chartSvg,
  FONT,
  type ChartJob,
  type Composed,
  type RenderInto,
  type Theme,
} from '../../src/views/shared/chart/still';

export const WIDTH = { default: 900, min: 480, max: 1600 } as const;

const here = dirname(fileURLToPath(import.meta.url));

// Bundled builds place resvg.wasm next to dist/; tests load it from node_modules.
async function wasm(): Promise<Buffer> {
  try {
    return await readFile(join(here, 'resvg.wasm'));
  } catch {
    return readFile(createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm'));
  }
}

let ready: Promise<Uint8Array[]> | null = null;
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

export interface SvgJob {
  svg: (width: number, theme: Theme) => Composed;
}

export type RenderJob = ChartJob | SvgJob;

export interface Png {
  data: Uint8Array;
  width: number;
  height: number;
}

export const render: RenderInto = (chart, className) => {
  const { document } = parseHTML('<!doctype html><html><body></body></html>');
  const el = document.createElement('div');
  el.setAttribute('class', className);
  el.innerHTML = renderToStaticMarkup(chart);
  return el;
};

let queue: Promise<unknown> = Promise.resolve();

async function toSvgs(jobs: readonly RenderJob[], width: number, theme: Theme): Promise<Composed[]> {
  const out: Composed[] = [];
  for (const j of jobs) out.push('svg' in j ? j.svg(width, theme) : await chartSvg(j, width, theme, render));
  return out;
}

export function renderCharts(jobs: readonly RenderJob[], width: number, theme: Theme): Promise<Png[]> {
  const w = Math.round(Math.min(WIDTH.max, Math.max(WIDTH.min, width)));
  const run = queue.then(async () => {
    const fonts = await init();
    const svgs = await toSvgs(jobs, w, theme);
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
