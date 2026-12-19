// Finds and runs `adomap-cli snapshot`, the only program this server starts. It reads the desktop
// app's data; with `--refresh` it fetches from the server itself. This process never sees a token.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type { Profile } from '../../src/api/generated/Profile';
import type { ProfileSource } from '../../src/api/generated/ProfileSource';
import type { ProjectOverlay } from '../../src/api/generated/ProjectOverlay';
import type { Snapshot } from '../../src/api/generated/Snapshot';

/** The only `format` of `adomap-cli snapshot` this package reads (docs/cli.md). */
export const SNAPSHOT_FORMAT = 1;

/** An error whose message is shown to the MCP client as the tool error. */
export class ToolError extends Error {}

/** The JSON `adomap-cli snapshot` prints. */
export interface SnapshotDoc {
  format: number;
  app_version: string;
  project: { id: string; name: string; team: string };
  profile: Profile;
  profile_source: ProfileSource;
  overlay: ProjectOverlay;
  fetched_at: number;
  refreshed: boolean;
  snapshot: Snapshot;
}

export interface Lookup {
  env: Readonly<Record<string, string | undefined>>;
  platform: string;
  isFile: (path: string) => boolean;
}

/** Where the desktop installers put adomap-cli (docs/cli.md). */
export function defaultLocations(platform: string, env: Lookup['env']): string[] {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA;
    return local ? [win32.join(local, 'adomap', 'adomap-cli.exe')] : [];
  }
  if (platform === 'darwin') return ['/Applications/adomap.app/Contents/MacOS/adomap-cli'];
  return ['/usr/bin/adomap-cli'];
}

/** `ADOMAP_BIN`, then `PATH`, then the default install location. Throws a ToolError saying where it looked. */
export function findCli({ env, platform, isFile }: Lookup): string {
  const fromEnv = env.ADOMAP_BIN?.trim();
  if (fromEnv) {
    if (isFile(fromEnv)) return fromEnv;
    throw new ToolError(`ADOMAP_BIN is "${fromEnv}", which is not a file. Set it to the full path of adomap-cli.`);
  }
  const p = platform === 'win32' ? win32 : posix;
  const name = platform === 'win32' ? 'adomap-cli.exe' : 'adomap-cli';
  for (const dir of (env.PATH ?? env.Path ?? '').split(p.delimiter)) {
    if (dir === '') continue;
    const candidate = p.join(dir, name);
    if (isFile(candidate)) return candidate;
  }
  const defaults = defaultLocations(platform, env);
  for (const loc of defaults) if (isFile(loc)) return loc;
  throw new ToolError(
    `adomap-cli not found (looked in ADOMAP_BIN, PATH${defaults.map((d) => `, ${d}`).join('')}). ` +
      'Install the adomap desktop app, or set ADOMAP_BIN to the full path of adomap-cli.',
  );
}

export function systemLookup(): Lookup {
  return {
    env: process.env,
    platform: process.platform,
    isFile: (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false,
  };
}

/** `adomap-cli: error [code]: message` on stderr. */
const ERROR_LINE = /^adomap-cli: error \[([a-z_]+)\]: (.*)$/m;

/** For a read without refresh that found no cached data: how to get some. */
function hint(code: string, message: string, refresh: boolean): string {
  if (code === 'not_found' && !refresh && /cache/i.test(message)) {
    return ' Call again with refresh: true to fetch it (adomap-cli never writes the app cache), or refresh the project in the app.';
  }
  return '';
}

/** Turns the program's result into the snapshot, or a ToolError with its message. */
export function parseResult(
  result: { exitCode: number | null; stdout: string; stderr: string },
  refresh: boolean,
): SnapshotDoc {
  if (result.exitCode !== 0) {
    const m = ERROR_LINE.exec(result.stderr);
    if (m) throw new ToolError(`adomap-cli: ${m[2]} [${m[1]}].${hint(m[1] ?? '', m[2] ?? '', refresh)}`);
    const first = result.stderr.split('\n').find((l) => l.trim() !== '') ?? '';
    if (result.exitCode === 2) {
      throw new ToolError(
        `adomap-cli refused its arguments (${first.trim()}). The installed adomap may not match this adomap-mcp version.`,
      );
    }
    throw new ToolError(`adomap-cli failed (exit ${result.exitCode ?? 'by signal'}): ${first.trim() || 'no message'}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(result.stdout);
  } catch {
    throw new ToolError('adomap-cli printed something that is not JSON.');
  }
  return checkDoc(doc);
}

/** Refuses any `format` but SNAPSHOT_FORMAT, and a shape missing what the tools read. */
export function checkDoc(doc: unknown): SnapshotDoc {
  if (typeof doc !== 'object' || doc === null) throw new ToolError('adomap-cli printed no JSON object.');
  const d = doc as Partial<SnapshotDoc>;
  if (d.format !== SNAPSHOT_FORMAT) {
    const app = typeof d.app_version === 'string' && /^\d+\.\d+\.\d+$/.test(d.app_version) ? d.app_version : null;
    throw new ToolError(
      `adomap-cli printed snapshot format ${JSON.stringify(d.format)}${app ? ` (adomap ${app})` : ''}; ` +
        `this adomap-mcp reads format ${SNAPSHOT_FORMAT} only. Use the adomap-mcp version that matches the installed ` +
        `adomap app${app ? `: npx -y adomap-mcp@${app}` : ''}.`,
    );
  }
  const s = d.snapshot;
  if (
    !d.profile ||
    !Array.isArray(d.profile.levels) ||
    !s ||
    !Array.isArray(s.items) ||
    !Array.isArray(s.dependencies) ||
    !Array.isArray(s.iterations)
  ) {
    throw new ToolError('adomap-cli printed format 1 without a profile or snapshot.');
  }
  return d as SnapshotDoc;
}

export interface SnapshotRequest {
  project?: string;
  refresh?: boolean;
}

/** How long a call waits for adomap-cli: a cached read is quick; a refresh fetches every item. */
export const TIMEOUT_MS = { read: 120_000, refresh: 300_000 } as const;

/** The arguments of `adomap-cli snapshot`. The project is one `--project=` element, so a name starting with `-` works. */
export function snapshotArgs(req: SnapshotRequest): string[] {
  const args = ['snapshot'];
  if (req.project !== undefined) args.push(`--project=${req.project}`);
  if (req.refresh) args.push('--refresh');
  return args;
}

/** Runs `adomap-cli snapshot`, for at most TIMEOUT_MS. */
export function runSnapshot(bin: string, req: SnapshotRequest): Promise<SnapshotDoc> {
  const timeout = req.refresh ? TIMEOUT_MS.refresh : TIMEOUT_MS.read;
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      snapshotArgs(req),
      { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout, windowsHide: true },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          if (error.killed) {
            const what = req.refresh
              ? 'Refresh the project in the adomap app instead (no time limit there), then call without refresh.'
              : 'Check that the adomap app data directory is reachable.';
            reject(new ToolError(`adomap-cli did not finish within ${timeout / 1000} s and was stopped. ${what}`));
            return;
          }
          const why = String(error.code ?? error.signal ?? error.message);
          reject(new ToolError(`adomap-cli could not run (${why}): ${bin}`));
          return;
        }
        try {
          resolve(parseResult({ exitCode: error ? (error.code as number) : 0, stdout, stderr }, req.refresh ?? false));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}
