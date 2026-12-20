import init, {
  check_history_request,
  detect_profile,
  fetch_history,
  fetch_snapshot,
  fill_profile_fields,
  list_presets,
  list_projects,
  list_teams,
  read_stored_profile,
  validate_profile,
} from 'adomap-wasm-pkg/adomap_wasm.js';
import wasmUrl from 'adomap-wasm-pkg/adomap_wasm_bg.wasm?url';
import type { WasmBridge } from './bridge';

/**
 * Loads the wasm module with `fetch` and `WebAssembly.instantiate` on its bytes. Not
 * `instantiateStreaming`: Azure DevOps Server 25H2 serves the file as
 * `application/wasm; api-version=...`, which streaming compilation refuses.
 *
 * Only the extension entries import this module: it needs the built package (`extension/pkg`).
 */
export async function loadBridge(): Promise<WasmBridge> {
  const res = await fetch(wasmUrl);
  if (!res.ok) throw new Error(`The module could not be downloaded (HTTP ${res.status}).`);
  await init({ module_or_path: await res.arrayBuffer() });
  return {
    list_presets,
    validate_profile,
    read_stored_profile,
    check_history_request,
    detect_profile,
    fetch_snapshot,
    fetch_history,
    list_projects,
    list_teams,
    fill_profile_fields,
  };
}
