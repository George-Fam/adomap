import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vite';
import { extension } from './scripts/licenses/rustCrates.js';
import { thirdPartyLicenses } from './scripts/licenses/thirdParty.js';

const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

// The web extension page. The server serves assets from
// /_apis/public/gallery/publisher/<pub>/extension/<id>/<ver>/assetbyname/..., so all URLs are relative.
// Output goes to dist-ext/; scripts/build-vsix.sh packages it. No inline scripts: the theme script
// stays the external public/theme.js, and the .wasm is emitted as a file (assetsInlineLimit 0).
//
// `adomap-wasm-pkg` is the wasm-bindgen output in extension/pkg/ (built by build-vsix.sh, not in
// git), or ADOMAP_WASM_PKG (scripts/e2e-ext.sh); src/ext/wasmPkg.d.ts declares it for the
// typechecker.
//
// `npm run ext:dev` serves extension/dev.html: the shell with a fake SDK host, against a running
// adomap-mock; extension/dev-widgets.html is a fake dashboard showing each widget at each of its sizes. Requests to `/<collection>/.../_apis/...` are proxied to it, so the page and the
// server share one origin, as in the hub (the wasm bridge only talks to its own origin). The
// dev pages are not part of the build.
const mock = process.env.ADOMAP_MOCK_URL ?? 'http://127.0.0.1:8095';
const wasmPkg = process.env.ADOMAP_WASM_PKG ?? here('extension/pkg');

export default defineConfig({
  root: 'extension',
  publicDir: '../public',
  base: './',
  clearScreen: false,
  plugins: [thirdPartyLicenses('The adomap web extension', extension)],
  resolve: {
    alias: { 'adomap-wasm-pkg': wasmPkg },
  },
  server: {
    port: 1421,
    strictPort: true,
    // Only what the dev page loads: its sources in ../src are outside the Vite root.
    fs: { allow: [here('extension'), here('src'), here('public'), here('node_modules'), wasmPkg] },
    // Collection, project and team routes.
    proxy: { '^/[^/]+/(?:[^/]+/){0,2}_apis/': { target: mock, changeOrigin: true } },
  },
  build: {
    outDir: '../dist-ext',
    emptyOutDir: true,
    target: 'es2022',
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    rollupOptions: {
      // The hub, the three dashboard widgets (#150) and their configuration pages.
      input: [
        'hub.html',
        'widget-burndown.html',
        'widget-summary.html',
        'widget-heldup.html',
        'widget-config.html',
        'widget-config-burndown.html',
      ].map((page) => here(`extension/${page}`)),
      output: {
        assetFileNames: (info) =>
          info.names.some((n) => n.endsWith('.wasm')) ? 'wasm/[name][extname]' : 'assets/[name]-[hash][extname]',
      },
    },
  },
});
