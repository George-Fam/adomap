import { describe, expect, it } from 'vitest';

/** The custom properties declared between `open` and the next `end`, by name. */
function declarations(css: string, open: string, end: string): Record<string, string> {
  const start = css.indexOf(open);
  expect(start, open).toBeGreaterThanOrEqual(0);
  const body = css.slice(start, css.indexOf(end, start));
  return Object.fromEntries([...body.matchAll(/^\s*(--[\w-]+):\s*(.+);$/gm)].map((m) => [m[1], m[2]]));
}

describe('dark tokens', () => {
  it('are the same in the system and the forced dark theme', async () => {
    // The page has no Node types; the CSS is read as text (vitest's CSS pipeline empties `?raw`).
    const node = 'node:fs';
    const { readFileSync } = (await import(/* @vite-ignore */ node)) as { readFileSync(url: URL, enc: 'utf8'): string };
    const css = readFileSync(new URL('./index.css', import.meta.url), 'utf8');
    const system = declarations(css, ":root:not([data-theme='light'])", '\n  }\n');
    const forced = declarations(css, "\n:root[data-theme='dark'] {", '\n}\n');
    expect(Object.keys(forced).length).toBeGreaterThan(20);
    expect(system).toEqual(forced);
  });
});
