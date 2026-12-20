// The wasm-bindgen output of `crates/adomap-wasm` (`--target web`), as the extension entry uses
// it. The package is built into `extension/pkg/` by `scripts/build-vsix.sh` and is not in git, so
// `vite.ext.config.ts` maps the `adomap-wasm-pkg` alias to it and this declaration stands in
// for its generated `.d.ts` during typechecking. Keep it in step with `src/browser.rs`.
declare module 'adomap-wasm-pkg/adomap_wasm.js' {
  export function list_presets(): string;
  export function validate_profile(profile_json: string): void;
  export function read_stored_profile(profile_json: string): string;
  export function check_history_request(request_json: string): void;
  export function detect_profile(settings_json: string, get_token: () => Promise<string>): Promise<string>;
  export function fetch_snapshot(
    settings_json: string,
    profile_json: string,
    get_token: () => Promise<string>,
  ): Promise<string>;
  export function fetch_history(
    settings_json: string,
    profile_json: string,
    request_json: string,
    get_token: () => Promise<string>,
  ): Promise<string>;
  export function list_projects(settings_json: string, get_token: () => Promise<string>): Promise<string>;
  export function list_teams(
    settings_json: string,
    project_id: string,
    get_token: () => Promise<string>,
  ): Promise<string>;
  export function fill_profile_fields(
    settings_json: string,
    profile_json: string,
    fields_json: string,
    get_token: () => Promise<string>,
  ): Promise<string>;
  /** Instantiates the module from its bytes (`WebAssembly.instantiate`). */
  export default function init(options: { module_or_path: BufferSource }): Promise<unknown>;
}

declare module 'adomap-wasm-pkg/adomap_wasm_bg.wasm?url' {
  const url: string;
  export default url;
}
