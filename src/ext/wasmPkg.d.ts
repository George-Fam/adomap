// Stands in for the generated extension/pkg .d.ts during typecheck; keep in sync with crates/adomap-wasm/src/browser.rs.
declare module 'adomap-wasm-pkg/adomap_wasm.js' {
  export function list_presets(): string;
  export function validate_profile(profile_json: string): void;
  export function read_stored_profile(profile_json: string): string;
  export function check_history_request(request_json: string): void;
  export function detect_profile(settings_json: string, get_token: () => Promise<string>): Promise<string>;
  export function check_process(settings_json: string, get_token: () => Promise<string>): Promise<string>;
  export function fetch_snapshot(
    settings_json: string,
    profile_json: string,
    parts: string,
    get_token: () => Promise<string>,
  ): Promise<string>;
  export function fetch_history(
    settings_json: string,
    profile_json: string,
    request_json: string,
    get_token: () => Promise<string>,
  ): Promise<string>;
  export function list_projects(settings_json: string, get_token: () => Promise<string>): Promise<string>;
  export function project_info(
    settings_json: string,
    project_id: string,
    get_token: () => Promise<string>,
  ): Promise<string>;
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
  export default function init(options: { module_or_path: BufferSource }): Promise<unknown>;
}

declare module 'adomap-wasm-pkg/adomap_wasm_bg.wasm?url' {
  const url: string;
  export default url;
}
