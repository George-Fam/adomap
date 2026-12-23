import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { HistoryRequest } from '../../src/api/generated/HistoryRequest';
import type { HistoryResult } from '../../src/api/generated/HistoryResult';
import type { Profile } from '../../src/api/generated/Profile';
import { after, historyOf, snapshot } from '../../src/testing/paceProject';
import { pdfText } from '../../src/testing/pdfText';
import { ASSIGNEE, OWNER, REPORT_PROFILE, reportItems } from '../../src/testing/reportProject';
import { ToolError, type SnapshotDoc } from './cli';
import { reportArgs, writeReport } from './report';
import { oneRead } from './source';

const items = reportItems(3, 8, 8);
const data = snapshot(items);
const doc = {
  format: 3,
  app_version: '0.8.0',
  project: { id: 'p', name: 'Demo', team: '' },
  profile: REPORT_PROFILE as Profile,
  fetched_at: Date.parse(after(4)) / 1000,
  refreshed: false,
  snapshot: data,
} as unknown as SnapshotDoc;

type Read = (req: HistoryRequest) => Promise<HistoryResult>;
const answers: Read = (req) => Promise.resolve(historyOf(data, req.instants));

const run = (argv: string[], read: Read = answers, load = () => Promise.resolve(doc)) => {
  const args = reportArgs(argv);
  if (!args) throw new Error('help');
  return writeReport(args, load, () => read);
};

describe('adomap-mcp report', () => {
  let dir = '';
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'adomap-report-'));
  });
  afterEach(() => rm(dir, { recursive: true }));

  it('writes the charts, and no name of a person when they are left out', async () => {
    const text = async (...more: string[]) => {
      const out = join(dir, `${more.length}.pdf`);
      expect(await run(['--out', out, ...more])).toEqual({ out, notes: [], complete: true });
      return pdfText(new Uint8Array(await readFile(out)));
    };
    const [full, none] = [await text(), await text('--leave-out-people', '--paper', 'letter')];
    for (const chart of ['Sprintburndown', 'Fullburndownandforecast', 'Velocity', 'Ideal'])
      expect(none.pages.join('')).toContain(chart);
    expect(full.pages.join('')).toContain(ASSIGNEE.replace(' ', ''));
    for (const part of [...ASSIGNEE.split(' '), ...OWNER.split(' ')])
      expect(none.pages.join('') + none.raw).not.toContain(part);
  });

  it('reads the history once for all its charts, and gives what separate reads give', async () => {
    const reads: HistoryRequest[] = [];
    const out = join(dir, 'r.pdf');
    await run(['--out', out], (req) => {
      reads.push(req);
      return answers(req);
    });
    expect(reads.map((r) => r.iteration)).toEqual([null]);
    expect(reads[0]?.instants.length).toBeGreaterThan(20);

    const own = { instants: reads[0]?.instants.slice(0, 3) ?? [], iteration: 'P\\S3' };
    const shared = oneRead(answers, items.length);
    const [narrow, whole] = await Promise.all([shared(own), shared({ ...own, iteration: null })]);
    const [full] = await Promise.all([answers(own)]);
    expect(whole).toEqual(full);
    expect(narrow.snapshots.map((x) => x.items.map((it) => it.id))).toEqual(
      full.snapshots.map((x) => x.items.filter((it) => it.iteration === 'P\\S3').map((it) => it.id)),
    );
  });

  it('asks a big project for its history in turns of 60 instants', async () => {
    const reads: number[] = [];
    let running = 0;
    const shared = oneRead(async (req) => {
      expect(++running).toBe(1);
      reads.push(req.instants.length);
      const r = await answers(req);
      running--;
      return r;
    }, items.length);
    const instants = Array.from({ length: 130 }, (_, i) => new Date(Date.UTC(2026, 0, 1 + i)).toISOString());
    const [a, b] = await Promise.all([
      shared({ instants, iteration: null }),
      shared({ instants: instants.slice(50, 70), iteration: 'P\\S1' }),
    ]);
    expect(reads).toEqual([60, 60, 10]);
    expect(a.snapshots.map((x) => x.instant)).toEqual(instants);
    expect(b.snapshots).toHaveLength(20);

    const huge: number[] = [];
    await oneRead((req) => {
      huge.push(req.instants.length);
      return answers(req);
    }, 15_000)({ instants: instants.slice(0, 50), iteration: null });
    expect(huge).toEqual([26, 24]);
  });

  it('says what is missing without its history, asks once, and tells the reader of the file nothing to click', async () => {
    let reads = 0;
    const out = join(dir, 'r.pdf');
    const written = await run(['--out', out], () => {
      reads += 1;
      return Promise.reject(new ToolError('No answer from tfs.example.com.'));
    });
    expect(reads).toBe(1);
    expect(written.complete).toBe(false);
    expect(written.notes).toEqual([
      'The report leaves out the sprint pace, the sprint burndown, the forecast: the history could not be read. No answer from tfs.example.com.',
    ]);
    const text = (await pdfText(new Uint8Array(await readFile(out)))).pages.join('');
    expect(text).toContain('Notinthisreport');
    expect(text).toContain('Velocity');
    expect(text).not.toMatch(/Refresh|example\.com|Sprintburndown.*Fullburndown/);
  });

  it('refuses a name that is taken before it reads anything', async () => {
    const out = join(dir, 'r.pdf');
    await writeFile(out, 'mine');
    const unread = () => Promise.reject(new Error('read'));
    await expect(run(['--out', out], unread, unread)).rejects.toThrow('exists already');
    expect(await readFile(out, 'utf8')).toBe('mine');
  });

  it('replaces a file only with a complete new one', async () => {
    const out = join(dir, 'r.pdf');
    await writeFile(out, 'mine');
    await expect(run(['--out', out, '--force'], answers, () => Promise.reject(new Error('no data')))).rejects.toThrow();
    expect(await readFile(out, 'utf8')).toBe('mine');
    await run(['--out', out, '--force']);
    expect((await readFile(out)).subarray(0, 5).toString()).toBe('%PDF-');
    expect(await readdir(dir)).toEqual(['r.pdf']);
    await expect(run(['--out', join(dir, 'none', 'r.pdf')])).rejects.toThrow('Could not write');
  });

  it('warns about letters the font does not have', async () => {
    const odd = { ...doc, snapshot: { ...data, items: data.items.map((it) => ({ ...it, title: '日本' })) } };
    const { notes, complete } = await run(['--out', join(dir, 'r.pdf')], answers, () => Promise.resolve(odd));
    expect(notes).toEqual([expect.stringContaining('are left blank. Look at the title of #')]);
    expect(complete).toBe(true);
  });

  it('refuses a paper or an option it does not know', () => {
    expect(() => reportArgs(['--paper', 'A3'])).toThrow('--paper must be A4 or Letter, not "A3".');
    expect(() => reportArgs(['--colour'])).toThrow('--colour');
    expect(() => reportArgs(['--out', ''])).toThrow('--out must not be empty.');
    expect(reportArgs(['--help'])).toBeNull();
  });
});
