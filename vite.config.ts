import { defineConfig } from 'vitest/config';
import { desktop } from './scripts/licenses/rustCrates.js';
import { thirdPartyLicenses } from './scripts/licenses/thirdParty.js';

// The page lives at the project root; the output (`dist`) is what Tauri embeds (see `frontendDist`).
export default defineConfig({
  base: './',
  clearScreen: false,
  plugins: [thirdPartyLicenses('The adomap desktop app', desktop)],
  server: { port: 1420, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022', modulePreload: false },
  // The report reads the sheets as text (?raw): Vitest empties CSS files by default.
  test: { include: ['src/**/*.test.ts'], environment: 'node', css: { include: [/\/src\/styles\/.+\.css/] } },
});
