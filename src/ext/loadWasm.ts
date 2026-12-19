import init, {
  adopt_profiles,
  check_delete,
  detect_profile,
  fetch_snapshot,
  fill_defaults,
  list_presets,
  list_projects,
  list_teams,
  prepare_save,
  resolve_profiles,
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
    detect_profile,
    fetch_snapshot,
    list_projects,
    list_teams,
    resolve_profiles,
    prepare_save,
    fill_defaults,
    adopt_profiles,
    check_delete,
  };
}
