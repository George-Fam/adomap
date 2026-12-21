import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { palette, resolve } from './render';

const root = join(import.meta.dirname, '..', '..', 'src');
const read = (...p: string[]): string => readFileSync(join(root, ...p), 'utf8');

describe('palette', () => {
  it('defines, in both themes, every variable the charts and their CSS use', () => {
    const sources = [
      ...['chart.css', 'burndown.css', 'sprint.css'].map((f) => read('styles', f)),
      ...['burndown', 'cumulative-flow', 'velocity', 'forecast', 'critical-path'].map((f) =>
        // Transition only: a chart converted to React is a .tsx file.
        existsSync(join(root, 'views', 'sprint', 'pace', `${f}.tsx`))
          ? read('views', 'sprint', 'pace', `${f}.tsx`)
          : read('views', 'sprint', 'pace', `${f}.ts`),
      ),
    ].join('\n');
    const used = new Set([...sources.matchAll(/var\((--[\w-]+)\)/g)].map((m) => m[1] as string));
    // Variables a sheet sets itself, and those set per element: a legend swatch's colour, a bar's width.
    for (const m of sources.matchAll(/(--[\w-]+)\s*:/g)) used.delete(m[1] as string);
    used.delete('--c');
    used.delete('--w');
    expect(used.size).toBeGreaterThan(5);
    for (const theme of ['light', 'dark'] as const) {
      const pal = palette(theme);
      // Colours, and the size tokens (font sizes, radii) in px.
      for (const v of used) expect(pal.get(v) ?? `${v} missing (${theme})`).toMatch(/^(#[0-9a-f]{6}|rgba\(|\d+px$)/i);
    }
    expect(palette('dark').get('--fg')).not.toBe(palette('light').get('--fg'));
  });

  it('resolves variables, color-mix with transparent, and rem', () => {
    const pal = new Map([
      ['--muted', '#6b6b70'],
      ['--a', 'var(--muted)'],
    ]);
    expect(resolve('color-mix(in srgb, var(--a) 22%, transparent)', pal)).toBe('rgba(107,107,112,0.22)');
    expect(resolve('0.75rem', pal)).toBe('10.5px');
  });
});
