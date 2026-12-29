import init, {
  check_history_request,
  detect_profile,
  check_process,
  fetch_history,
  fetch_snapshot,
  fill_profile_fields,
  list_presets,
  list_projects,
  project_info,
  list_teams,
  read_stored_profile,
  validate_profile,
} from 'adomap-wasm-pkg/adomap_wasm.js';
import wasmUrl from 'adomap-wasm-pkg/adomap_wasm_bg.wasm?url';
import type { WasmBridge } from './bridge';

// Uses arrayBuffer() instead of instantiateStreaming because Azure DevOps Server serves
// .wasm with an api-version parameter in Content-Type, which streaming compilation rejects.
// Only extension entries import this module because it depends on the built extension/pkg.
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
    check_process,
    fetch_snapshot,
    fetch_history,
    list_projects,
    project_info,
    list_teams,
    fill_profile_fields,
  };
}
