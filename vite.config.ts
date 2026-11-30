import { defineConfig } from 'vitest/config';

// The page lives at the project root; the output (`dist`) is what Tauri embeds (see `frontendDist`).
export default defineConfig({
  base: './',
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  build: { outDir: 'dist', emptyOutDir: true, target: 'es2022', modulePreload: false },
  test: { include: ['src/**/*.test.ts'], environment: 'node' },
});
