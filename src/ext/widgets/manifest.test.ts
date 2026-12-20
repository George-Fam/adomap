import { describe, expect, it } from 'vitest';
import { CELL_PX, GAP_PX, SIZES, spanPx } from './render';
import { WIDGET_KINDS } from './settings';

interface Contribution {
  id: string;
  type: string;
  targets: string[];
  properties: {
    uri?: string;
    previewImageUrl?: string;
    supportedSizes?: Array<{ rowSpan: number; columnSpan: number }>;
  };
}

describe('widget manifest', () => {
  it('declares each widget with the sizes its layout is made for, and the shared configuration', async () => {
    // The page has no Node types; the manifest is read as text, as `tokens.test.ts` reads the CSS.
    const node = 'node:fs';
    const { readFileSync } = (await import(/* @vite-ignore */ node)) as {
      readFileSync(url: URL, enc: 'utf8' | 'latin1'): string;
    };
    const manifest = JSON.parse(
      readFileSync(new URL('../../../extension/vss-extension.json', import.meta.url), 'utf8'),
    ) as {
      contributions: Contribution[];
      files: Array<{ packagePath: string; addressable?: boolean }>;
      scopes: string[];
    };
    const byId = new Map(manifest.contributions.map((c) => [c.id, c]));
    expect(manifest.scopes).toEqual(['vso.work']);
    expect(byId.get('adomap-widget-config')?.type).toBe('ms.vss-dashboards-web.widget-configuration');
    for (const kind of WIDGET_KINDS) {
      const c = byId.get(`adomap-widget-${kind}`);
      expect(c?.type).toBe('ms.vss-dashboards-web.widget');
      expect(c?.targets).toEqual(['ms.vss-dashboards-web.widget-catalog', '.adomap-widget-config']);
      expect(c?.properties.uri).toBe(`widget-${kind}.html`);
      const sizes = c?.properties.supportedSizes?.map((s) => ({ columnSpan: s.columnSpan, rowSpan: s.rowSpan }));
      expect(sizes).toEqual(SIZES[kind]);
      expect(manifest.files.some((f) => f.packagePath === `widget-${kind}.html`)).toBe(true);
      // The catalog preview (330 x 160 px, per Microsoft's widget docs), packaged and addressable.
      const preview = `images/preview-${kind}.png`;
      expect(c?.properties.previewImageUrl).toBe(preview);
      expect(manifest.files.find((f) => f.packagePath === preview)?.addressable).toBe(true);
      const png = readFileSync(new URL(`../../../extension/${preview}`, import.meta.url), 'latin1');
      expect([png.charCodeAt(19), png.charCodeAt(23)]).toEqual([330 & 255, 160]);
      expect(png.charCodeAt(18)).toBe(1);
    }
  });

  it('converts cells to pixels as the dashboard grid does', () => {
    expect([CELL_PX, GAP_PX]).toEqual([160, 10]);
    expect([spanPx(1), spanPx(2), spanPx(4)]).toEqual([160, 330, 670]);
  });
});
