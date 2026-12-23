import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';
import { thirdPartyLicenses } from '../scripts/licenses/thirdParty.js';

// One Node ES module, dist/adomap-mcp.js: the MCP layer (src/), the page's models and pace charts
// it imports from ../src, and @modelcontextprotocol/sdk, linkedom and @resvg/resvg-wasm with their
// dependencies; next to it dist/resvg.wasm, and fonts/ beside dist/. The npm package ships them with
// no runtime dependencies. `npm run build` in mcp/; Vite and Vitest come from the repository root.
const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')) as { version: string };
const resvgWasm = createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm');

// The repository's licence, and the file render.ts loads from next to the bundle.
function files(): Plugin {
  return {
    name: 'adomap-files',
    apply: 'build',
    generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'resvg.wasm', source: readFileSync(resvgWasm) });
      this.emitFile({ type: 'asset', fileName: 'LICENSE', source: readFileSync(join(here, '..', 'LICENSE'), 'utf8') });
    },
  };
}

export default defineConfig({
  root: here,
  clearScreen: false,
  // React's production build: the development one is larger and slower.
  define: { __VERSION__: JSON.stringify(pkg.version), 'process.env.NODE_ENV': JSON.stringify('production') },
  plugins: [files(), thirdPartyLicenses('adomap-mcp')],
  ssr: { noExternal: true, target: 'node' },
  build: {
    ssr: join(here, 'src', 'main.ts'),
    outDir: join(here, 'dist'),
    emptyOutDir: true,
    target: 'node20',
    minify: false,
    rolldownOptions: {
      output: { entryFileNames: 'adomap-mcp.js', chunkFileNames: '[name].js', banner: '#!/usr/bin/env node' },
    },
  },
  // The app's sheets as text (render.ts imports them with ?raw): Vitest empties CSS files by default.
  test: { include: ['src/**/*.test.ts'], environment: 'node', css: { include: [/\/src\/styles\/.+\.css/] } },
});
