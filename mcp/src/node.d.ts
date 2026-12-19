// The few Node APIs this package uses. The repository has no @types/node; these declarations
// cover only what the code calls, with the signatures Node documents.

declare const process: {
  readonly env: Record<string, string | undefined>;
  readonly platform: string;
  readonly stderr: { write(chunk: string): boolean };
  exitCode: number | undefined;
};

declare module 'node:child_process' {
  interface ExecFileError extends Error {
    /** Exit code, or a system error name such as "ENOENT" when the program did not start. */
    code?: number | string | null;
    killed?: boolean;
    signal?: string | null;
  }
  interface ExecFileOptions {
    encoding: 'utf8';
    maxBuffer?: number;
    timeout?: number;
    windowsHide?: boolean;
  }
  export function execFile(
    file: string,
    args: readonly string[],
    options: ExecFileOptions,
    callback: (error: ExecFileError | null, stdout: string, stderr: string) => void,
  ): unknown;
}

declare module 'node:fs' {
  interface Stats {
    isFile(): boolean;
  }
  export function statSync(path: string, options: { throwIfNoEntry: false }): Stats | undefined;
}

declare module 'node:path' {
  interface PlatformPath {
    join(...parts: string[]): string;
    readonly delimiter: string;
  }
  export const posix: PlatformPath;
  export const win32: PlatformPath;
}
