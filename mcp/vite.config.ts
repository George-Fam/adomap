import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizePath, type Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

// One Node ES module, dist/adomap-mcp.js: the MCP layer (src/), the page's models and pace charts
// it imports from ../src, and @modelcontextprotocol/sdk, linkedom and @resvg/resvg-wasm with their
// dependencies; next to it dist/resvg.wasm, and fonts/ beside dist/. The npm package ships them with
// no runtime dependencies. `npm run build` in mcp/; Vite and Vitest come from the repository root.
const here = dirname(fileURLToPath(import.meta.url));
const pkg = JSON.parse(readFileSync(join(here, 'package.json'), 'utf8')) as { version: string };
// Module ids use `/` on every platform once normalised, Windows included.
const NM = '/node_modules/';
const resvgWasm = createRequire(import.meta.url).resolve('@resvg/resvg-wasm/index_bg.wasm');

/**
 * dist/LICENSE (the repository's) and dist/THIRD_PARTY_LICENSES.txt: the licence of every npm
 * package that ends up in the bundle, which their licences ask to ship with it.
 */
function licenses(): Plugin {
  return {
    name: 'adomap-licenses',
    apply: 'build',
    generateBundle(_options, bundle) {
      const roots = new Set<string>();
      for (const chunk of Object.values(bundle)) {
        if (chunk.type !== 'chunk') continue;
        for (const raw of chunk.moduleIds) {
          const id = normalizePath(raw);
          const at = id.lastIndexOf(NM);
          if (at < 0) continue;
          const rest = id.slice(at + NM.length).split('/');
          const name = rest[0]?.startsWith('@') ? `${rest[0]}/${rest[1]}` : rest[0];
          if (name) roots.add(id.slice(0, at + NM.length) + name);
        }
      }
      const parts = [...roots].sort().map((dir) => {
        const meta = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
          name: string;
          version: string;
          license?: string;
          repository?: string | { url?: string };
        };
        const file = readdirSync(dir).find((f) => /^(licen[cs]e|copying)(\.|$)/i.test(f));
        // A package without its licence file (@resvg/resvg-wasm): the licence's text from licenses/.
        const known = join(here, 'licenses', `${meta.license ?? ''}.txt`);
        const text = file
          ? readFileSync(join(dir, file), 'utf8').trim()
          : existsSync(known)
            ? readFileSync(known, 'utf8').trim()
            : '(no licence file in the package)';
        const repo = typeof meta.repository === 'string' ? meta.repository : meta.repository?.url;
        const source = repo ? `\nSource: ${repo}` : '';
        return `${meta.name}@${meta.version} (${meta.license ?? 'unknown'})${source}\n\n${text}\n`;
      });
      // render.ts loads it from next to the bundle.
      this.emitFile({ type: 'asset', fileName: 'resvg.wasm', source: readFileSync(resvgWasm) });
      this.emitFile({ type: 'asset', fileName: 'LICENSE', source: readFileSync(join(here, '..', 'LICENSE'), 'utf8') });
      this.emitFile({
        type: 'asset',
        fileName: 'THIRD_PARTY_LICENSES.txt',
        source: `adomap-mcp bundles these packages.\n\n${parts.join(`\n${'-'.repeat(72)}\n\n`)}`,
      });
    },
  };
}

export default defineConfig({
  root: here,
  clearScreen: false,
  // React's production build: the development one is larger and slower.
  define: { __VERSION__: JSON.stringify(pkg.version), 'process.env.NODE_ENV': JSON.stringify('production') },
  plugins: [licenses()],
  ssr: { noExternal: true, target: 'node' },
  build: {
    ssr: join(here, 'src', 'main.ts'),
    outDir: join(here, 'dist'),
    emptyOutDir: true,
    target: 'node20',
    minify: false,
    rolldownOptions: {
      output: { entryFileNames: 'adomap-mcp.js', banner: '#!/usr/bin/env node', codeSplitting: false },
    },
  },
  // The app's sheets as text (render.ts imports them with ?raw): Vitest empties CSS files by default.
  test: { include: ['src/**/*.test.ts'], environment: 'node', css: { include: [/\/src\/styles\/.+\.css/] } },
});
