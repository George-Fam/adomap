export interface RustSpec {
  programs: { crate: string; args: string[] }[];
  targets: string[];
}

export function desktop(target?: string): RustSpec;
export function extension(): RustSpec;
