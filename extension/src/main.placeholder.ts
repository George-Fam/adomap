// Placeholder entry so the extension build and packaging can be proven before #29.
// #29 replaces it with src/main.ext.ts (change the script tag in extension/hub.html).
import init from '../pkg/adomap_wasm.js';

const app = document.getElementById('app');
init()
  .then(() => {
    if (app) app.textContent = 'adomap: wasm loaded';
  })
  .catch((e: unknown) => {
    if (app) app.textContent = `adomap: wasm failed to load: ${String(e)}`;
  });
