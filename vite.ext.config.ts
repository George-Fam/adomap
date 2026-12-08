import { defineConfig } from 'vite';

// The web extension page. The server serves assets from
// /_apis/public/gallery/publisher/<pub>/extension/<id>/<ver>/assetbyname/..., so all URLs are relative.
// Output goes to dist-ext/; scripts/build-vsix.sh packages it. No inline scripts: the theme script
// stays the external public/theme.js, and the .wasm is emitted as a file (assetsInlineLimit 0).
export default defineConfig({
  root: 'extension',
  publicDir: '../public',
  base: './',
  clearScreen: false,
  build: {
    outDir: '../dist-ext',
    emptyOutDir: true,
    target: 'es2022',
    modulePreload: false,
    assetsInlineLimit: 0,
    rollupOptions: {
      input: 'extension/hub.html',
      output: {
        assetFileNames: (info) =>
          info.names.some((n) => n.endsWith('.wasm')) ? 'wasm/[name][extname]' : 'assets/[name]-[hash][extname]',
      },
    },
  },
});
