// `adomap-mcp report`: the app's PDF report as a file, without the MCP server.
import { rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import type { HistoryResult } from '../../src/api/generated/HistoryResult';
import { shareHistory } from '../../src/domain/pace/share';
import { noFilters } from '../../src/domain/workspace';
import { exportFileName } from '../../src/domain/export/files';
import { mapOptionsFor, viewContext } from '../../src/views/context';
import { reportCharts } from '../../src/views/report/charts';
import { buildReport, missingParts, withoutPeople } from '../../src/views/report/data';
import type { Paper } from '../../src/views/report/definition';
import { lettersText } from '../../src/views/report/fonts';
import { makePdf } from '../../src/views/report/pdf';
import { levelOptions } from './args';
import { ToolError, type SnapshotDoc, type SnapshotRequest } from './cli';
import { render } from './render';
import { oneRead } from './source';

export const REPORT_HELP = `Usage: adomap-mcp report [options]

Writes the status report of a project as a PDF file. Reads the data the adomap app fetched last.

  --project NAME       Project name or id. Default: the project the app shows.
  --refresh            Fetch fresh data first (read-only).
  --card-level NAME    Level of the cards, for example Stories. Default: as in the app.
  --paper A4|Letter    Paper size. Default: A4.
  --leave-out-people   Leave out assignees and external owners. A name typed in a title or a blocked reason stays.
  --out FILE           File to write. Default: <project>-report-<date>.pdf in this folder.
  --force              Replace the file if it exists.
  --help               Show this text.

Prints the name of the file. Exit codes: 0 done, 1 no report, 3 report written without some parts, because the
history could not be read (stderr says which and why).
`;

export interface ReportArgs {
  source: SnapshotRequest;
  cardLevel?: string;
  paper: Paper;
  people: boolean;
  out?: string;
  force: boolean;
}

const PAPERS: Record<string, Paper> = { a4: 'A4', letter: 'LETTER' };

// Null asks for the help text.
export function reportArgs(argv: readonly string[]): ReportArgs | null {
  const text = { type: 'string' } as const;
  const flag = { type: 'boolean', default: false } as const;
  let v;
  try {
    v = parseArgs({
      args: [...argv],
      options: {
        project: text,
        refresh: flag,
        'card-level': text,
        paper: text,
        'leave-out-people': flag,
        out: text,
        force: flag,
        help: flag,
      },
    }).values;
  } catch (e) {
    throw new ToolError(`${e instanceof Error ? e.message : String(e)} See adomap-mcp report --help.`);
  }
  if (v.help) return null;
  for (const name of ['project', 'card-level', 'paper', 'out'] as const)
    if (v[name]?.trim() === '') throw new ToolError(`--${name} must not be empty.`);
  const paper = PAPERS[(v.paper ?? 'A4').toLowerCase()];
  if (!paper) throw new ToolError(`--paper must be A4 or Letter, not "${v.paper}".`);
  return {
    source: { ...(v.project ? { project: v.project } : {}), refresh: v.refresh },
    ...(v['card-level'] ? { cardLevel: v['card-level'] } : {}),
    paper,
    people: !v['leave-out-people'],
    ...(v.out ? { out: v.out } : {}),
    force: v.force,
  };
}

export type History = (req: HistoryRequest) => Promise<HistoryResult>;

export interface Written {
  out: string;
  // Lines for stderr.
  notes: string[];
  // False when a part is missing because the history could not be read.
  complete: boolean;
}

async function reportPdf(
  doc: SnapshotDoc,
  { cardLevel, paper, people }: ReportArgs,
  load: History,
  now: Date,
): Promise<Omit<Written, 'out'> & { pdf: Uint8Array }> {
  const { snapshot, profile, project } = doc;
  const team = project.team.trim();
  const levels = levelOptions(profile, { card_level: cardLevel });
  const options = mapOptionsFor(snapshot, profile, levels);
  const ctx = viewContext(snapshot, profile, doc.fetched_at, options, team === '', project.team_units);
  const history = oneRead(load, snapshot.items.length);
  const report = await buildReport({
    ctx: { ...ctx, projectName: project.name },
    team: team === '' ? null : team,
    fetchedAt: doc.fetched_at,
    filters: noFilters,
    workingOnly: false,
    snoozes: {},
    now: now.toISOString(),
    history: shareHistory((req) =>
      history(req).catch((e: unknown) => ({
        code: 'unexpected' as const,
        message: e instanceof Error ? e.message : String(e),
      })),
    ),
  });
  const scope = team === '' ? 'Whole project' : team;
  const charts = await reportCharts(report, scope, { workingOnly: false, overlays: new Set() }, render);
  const data = people ? report.data : withoutPeople(report.data);
  const { missing } = report;
  const letters = lettersText(data);
  const notes = [
    ...(missing
      ? [`The report leaves out ${missingParts(missing).join(', ')}: the history could not be read. ${missing.why}`]
      : []),
    ...(letters ? [letters] : []),
  ];
  return { pdf: await makePdf(data, charts, paper), notes, complete: missing === null };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

const taken = (out: string): ToolError =>
  new ToolError(`${out} exists already. Use --force to replace it, or --out for another name.`);

// With `force`, the old file stays until the new one is complete.
async function write(out: string, pdf: Uint8Array, force: boolean): Promise<void> {
  const draft = join(dirname(out), `.${basename(out)}.${process.pid}.tmp`);
  try {
    if (!force) return await writeFile(out, pdf, { flag: 'wx' });
    await writeFile(draft, pdf, { flag: 'wx' });
    await rename(draft, out);
  } catch (e) {
    if (force) await rm(draft, { force: true });
    const code = (e as NodeJS.ErrnoException).code;
    throw code === 'EEXIST' ? taken(out) : new ToolError(`Could not write ${out} (${code ?? 'unknown error'}).`);
  }
}

export async function writeReport(
  args: ReportArgs,
  load: (req: SnapshotRequest) => Promise<SnapshotDoc>,
  history: (project: SnapshotDoc['project']) => History,
): Promise<Written> {
  const now = new Date();
  const free = async (out: string): Promise<string> => {
    if (!args.force && (await exists(out))) throw taken(out);
    return out;
  };
  const nameFor = (project: string): string => args.out ?? exportFileName(project, 'report', now, 'pdf');
  // Before anything is read, when the name is known by then. The project the app shows is only known afterwards.
  if (args.out !== undefined || args.source.project !== undefined) await free(nameFor(args.source.project ?? ''));
  const doc = await load(args.source);
  const out = await free(nameFor(doc.project.name));
  const { pdf, ...rest } = await reportPdf(doc, args, history(doc.project), now);
  await write(out, pdf, args.force);
  return { out, ...rest };
}
