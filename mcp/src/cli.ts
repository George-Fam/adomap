// Finds and runs `adomap-cli`, the only program this server starts: `snapshot` reads the desktop
// app's data (with `--refresh` it fetches from the server itself), `history` the pace charts'
// history. This process never sees a token.
import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import { posix, win32 } from 'node:path';
import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import type { HistoryResult } from '../../src/api/generated/HistoryResult';
import type { Profile } from '../../src/api/generated/Profile';
import type { ProfileSource } from '../../src/api/generated/ProfileSource';
import type { ProjectOverlay } from '../../src/api/generated/ProjectOverlay';
import type { Snapshot } from '../../src/api/generated/Snapshot';
import { primaryOnly } from '../../src/domain/teams';

/**
 * The `format`s of `adomap-cli snapshot` and `history` this package reads (docs/cli.md). Format 2
 * (adomap 0.7) may hold lane teams' items besides the primary team's (#153); `checkDoc` keeps
 * the primary team's.
 */
export const SNAPSHOT_FORMATS: readonly number[] = [1, 2];

/** An error whose message is shown to the MCP client as the tool error. */
export class ToolError extends Error {}

/** The JSON `adomap-cli snapshot` prints. */
export interface SnapshotDoc {
  format: number;
  app_version: string;
  /** `lane_teams` from format 2 on. */
  project: { id: string; name: string; team: string; lane_teams?: string[] };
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

interface CliResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

/** The program's JSON output, or a ToolError with its message. */
function parseOutput(result: CliResult, refresh: boolean): unknown {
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
  try {
    return JSON.parse(result.stdout);
  } catch {
    throw new ToolError('adomap-cli printed something that is not JSON.');
  }
}

/** Turns the program's result into the snapshot, or a ToolError with its message. */
export function parseResult(result: CliResult, refresh: boolean): SnapshotDoc {
  return checkDoc(parseOutput(result, refresh));
}

/** Refuses a `format` not in SNAPSHOT_FORMATS, naming the version of adomap-mcp to use. */
function checkFormat(d: { format?: unknown; app_version?: unknown }, what: string): void {
  if (typeof d.format === 'number' && SNAPSHOT_FORMATS.includes(d.format)) return;
  const app = typeof d.app_version === 'string' && /^\d+\.\d+\.\d+$/.test(d.app_version) ? d.app_version : null;
  throw new ToolError(
    `adomap-cli printed ${what} format ${JSON.stringify(d.format)}${app ? ` (adomap ${app})` : ''}; ` +
      `this adomap-mcp reads formats ${SNAPSHOT_FORMATS.join(' and ')} only. Use the adomap-mcp version that matches the installed ` +
      `adomap app${app ? `: npx -y adomap-mcp@${app}` : ''}.`,
  );
}

/**
 * Refuses a `format` not in SNAPSHOT_FORMATS, and a shape missing what the tools read. With lane
 * teams (format 2), the snapshot is narrowed to the primary team's items and their parents, as
 * the app's views other than the Roadmap and Blockers show it.
 */
export function checkDoc(doc: unknown): SnapshotDoc {
  if (typeof doc !== 'object' || doc === null) throw new ToolError('adomap-cli printed no JSON object.');
  const d = doc as Partial<SnapshotDoc>;
  checkFormat(d, 'snapshot');
  const s = d.snapshot;
  if (
    !d.profile ||
    !Array.isArray(d.profile.levels) ||
    !s ||
    !Array.isArray(s.items) ||
    !Array.isArray(s.dependencies) ||
    !Array.isArray(s.iterations)
  ) {
    throw new ToolError(`adomap-cli printed format ${String(d.format)} without a profile or snapshot.`);
  }
  const full = d as SnapshotDoc;
  return { ...full, snapshot: primaryOnly(full.snapshot, (full.project?.team ?? '').trim() === '') };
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

/**
 * Runs adomap-cli with `args` for at most `timeout` ms, and parses its JSON output. `refresh`: it
 * fetches from the server (no hint to refresh); `stopped`: what to do when it timed out.
 */
function runCli(
  bin: string,
  args: string[],
  o: { timeout: number; refresh: boolean; stopped: string },
): Promise<unknown> {
  const { timeout, refresh } = o;
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout, windowsHide: true },
      (error, stdout, stderr) => {
        if (error && typeof error.code !== 'number') {
          if (error.killed) {
            reject(new ToolError(`adomap-cli did not finish within ${timeout / 1000} s and was stopped. ${o.stopped}`));
            return;
          }
          const why = String(error.code ?? error.signal ?? error.message);
          reject(new ToolError(`adomap-cli could not run (${why}): ${bin}`));
          return;
        }
        try {
          resolve(parseOutput({ exitCode: error ? (error.code as number) : 0, stdout, stderr }, refresh));
        } catch (e) {
          reject(e);
        }
      },
    );
  });
}

/** Runs `adomap-cli snapshot`, for at most TIMEOUT_MS. */
export async function runSnapshot(bin: string, req: SnapshotRequest): Promise<SnapshotDoc> {
  const refresh = req.refresh ?? false;
  const stopped = refresh
    ? 'Refresh the project in the adomap app instead (no time limit there), then call without refresh.'
    : 'Check that the adomap app data directory is reachable.';
  const timeout = refresh ? TIMEOUT_MS.refresh : TIMEOUT_MS.read;
  return checkDoc(await runCli(bin, snapshotArgs(req), { timeout, refresh, stopped }));
}

/** The arguments of `adomap-cli history` for a project (its id) and the app's history request. */
export function historyArgs(project: string, req: HistoryRequest): string[] {
  const args = ['history', `--project=${project}`, `--instants=${req.instants.join(',')}`];
  if (req.iteration !== null) args.push(`--iteration=${req.iteration}`);
  return args;
}

/** Refuses a `format` not in SNAPSHOT_FORMATS, and a shape without the history answer. */
export function checkHistory(doc: unknown): HistoryResult {
  if (typeof doc !== 'object' || doc === null) throw new ToolError('adomap-cli printed no JSON object.');
  const d = doc as Partial<HistoryResult> & { format?: unknown; app_version?: unknown };
  checkFormat(d, 'history');
  if (!Array.isArray(d.snapshots) || !Array.isArray(d.future) || !Array.isArray(d.warnings)) {
    throw new ToolError(`adomap-cli printed history format ${String(d.format)} without its snapshots.`);
  }
  return { snapshots: d.snapshots, future: d.future, warnings: d.warnings };
}

/**
 * Runs `adomap-cli history` for at most TIMEOUT_MS.refresh: instants the app has not cached
 * (always "now") are fetched from the server.
 */
export async function runHistory(bin: string, project: string, req: HistoryRequest): Promise<HistoryResult> {
  const stopped = 'The server did not answer the history request in time; try again later.';
  return checkHistory(
    await runCli(bin, historyArgs(project, req), { timeout: TIMEOUT_MS.refresh, refresh: true, stopped }),
  );
}
