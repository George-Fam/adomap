import { describe, expect, it } from 'vitest';
import { pdfText } from '../../testing/pdfText';
import { ASSIGNEE, OWNER, reportInput, reportItems } from '../../testing/reportProject';
import { workItem } from '../../testing/workItem';
import { clip } from './text';
import { buildReport, LIMITS, withoutPeople, type ReportData, type ReportInput } from './data';
import { roadmapCut, type Paper } from './definition';
import { makePdf } from './pdf';

// How the metadata writes a text that is not plain ASCII.
const wide = (text: string): string => [...text].map((c) => `\u0000${c}`).join('');
const bare = (name: string): string => name.replace(/ /g, '');

async function pagesOf(input: ReportInput, paper: Paper = 'A4', change = (d: ReportData): ReportData => d) {
  return pdfText(await makePdf(change((await buildReport(input)).data), [], paper));
}

describe('the finished file', () => {
  it('holds the names of people only when they are asked for', async () => {
    const input = reportInput(reportItems(3, 8, 8));
    const [full, none] = [await pagesOf(input), await pagesOf(input, 'A4', withoutPeople)];
    const all = (f: { pages: string[]; raw: string }): string => f.pages.join('') + f.raw;
    for (const name of [ASSIGNEE, OWNER]) expect(full.pages.join('')).toContain(bare(name));
    for (const part of [...ASSIGNEE.split(' '), ...OWNER.split(' '), 'Assignee', 'externalowner']) {
      expect(all(none)).not.toContain(part);
      expect(all(none)).not.toContain(wide(part));
    }
    expect(none.pages.join('')).toContain('Noroom');
    expect(none.raw).toContain('(Demo: status report)');
  });

  it('repeats the head of a long table and lists every card once', async () => {
    const items = reportItems(4, 60, 8);
    const { data } = await buildReport(reportInput(items));
    const { pages } = await pdfText(await makePdf({ ...data, roadmap: null }, [], 'LETTER'));
    const table = pages.slice(1);
    expect(table.length).toBeGreaterThan(3);
    for (const [i, page] of table.entries()) {
      expect(page).toContain('#TitleTypeStateSprintAssigneePoints');
      expect(page).toContain(`Page${i + 2}of${pages.length}`);
    }
    const all = table.join('');
    for (const { title } of data.items.rows) expect(all.split(title).length - 1).toBe(1);
  });

  it('breaks a word that is wider than its column, so that no column leaves the page', async () => {
    const [first, ...rest] = reportItems(2, 8, 8);
    if (!first) throw new Error('no item');
    const word = 'Unbroken'.repeat(30);
    const items = [first, ...rest.map((it) => ({ ...it, title: word, assignee: word, blocked_reason: word }))];
    const { raw, pages } = await pagesOf(reportInput(items));
    const xs = [...raw.matchAll(/ 1 0 0 1 ([\d.]+) [\d.]+ Tm|\n1 0 0 1 ([\d.]+) [\d.]+ Tm/g)].map((m) =>
      Number(m[1] ?? m[2]),
    );
    expect(xs.length).toBeGreaterThan(100);
    // Upright pages are 595 wide, the Roadmap 842; its own texts are placed inside its drawing.
    expect(Math.max(...xs)).toBeLessThan(842 - 36);
    expect(pages.at(-1)).toContain(word);
  });

  it.each(['A4', 'LETTER'] as const)('cuts a long and wide Roadmap into whole pages on %s', async (paper) => {
    const input = reportInput(reportItems(6, 40, 30), { sprints: 30 });
    const { data } = await buildReport(input);
    const roadmap = data.roadmap;
    if (!roadmap) throw new Error('no Roadmap');
    const { pages } = await pdfText(await makePdf(data, [], paper));
    const drawn = pages.filter((p) => p.startsWith('Roadmap'));
    const { perRows, perColumns } = roadmapCut(paper);
    expect(perColumns).toBeLessThan(26);
    expect(drawn.length).toBeGreaterThan(Math.floor(roadmap.rows.length / perRows));
    for (const p of drawn) {
      expect(p).toMatch(/^RoadmapS\d+to(S\d+|Unplanned),cards\d+to\d+of/);
      expect(p).toContain('Notstarted');
      expect(p).toMatch(/Page\d+of\d+$/);
    }
    // No page breaks inside a Roadmap page: each one is page 1, or a Roadmap page, or a page of the table.
    const table = pages.filter((p) => p.includes('#TitleTypeState'));
    expect(pages.length).toBe(1 + drawn.length + table.length);
    for (const r of roadmap.rows) if (r.kind === 'card') expect(drawn.join('')).toContain(r.title);
  });

  it('keeps page 1 to one page with the longest texts', async () => {
    const long = 'Wide wording that never seems to end '.repeat(8);
    const { data } = await buildReport(reportInput(reportItems(3, 8, 8)));
    const [name, short] = [clip(long, LIMITS.name), clip(long, LIMITS.short)];
    const pace =
      'Working day 10: 100% of points left (usually 100% at this point in the last 6 sprints). ' +
      `${short}, counting ${short}. Critical path is late.`;
    const row = {
      id: 123456,
      title: clip(long, LIMITS.title),
      why: clip(long, LIMITS.why),
      who: clip(long, LIMITS.who),
    };
    const worst: ReportData = {
      ...data,
      title: `${clip(long, LIMITS.title)}: status report`,
      about: `Team ${name}. ${name}, 28 Dec 2026\u20138 Jan 2027.`,
      figures: data.figures.map((f, i) => ({
        ...f,
        value: i === 0 ? 'Ahead of usual pace' : f.label ? '1234 items' : f.value,
        label: i === 0 ? pace : f.label && clip(long, LIMITS.figure),
      })),
      decisions: { note: 'top 5 of 999', rows: Array.from({ length: 5 }, () => row), after: [clip(long, 120)] },
      changes: {
        since: 'since 1 Dec, 10:00',
        lines: Array.from({ length: LIMITS.lines + 3 }, () => clip(long, LIMITS.line)),
      },
      forecast: { note: '', lines: Array.from({ length: LIMITS.notes + 2 }, () => clip(long, 220)), rest: [] },
      roadmap: null,
    };
    const alone = {
      ...worst,
      changes: null,
      forecast: { ...worst.forecast, lines: Array.from({ length: LIMITS.alone + 2 }, () => clip(long, 220)) },
    };
    for (const d of [worst, alone]) {
      const { pages } = await pdfText(await makePdf(d, [], 'LETTER'));
      expect(pages[1]).toMatch(/^Opencards/);
    }
  });

  it('is made for a project without items, without sprints and without a points field', async () => {
    const empty = await pagesOf(reportInput([]));
    expect(empty.pages).toHaveLength(2);
    expect(empty.pages[0]).toContain('Nothingneedsattentionrightnow.');
    expect(empty.pages[1]).toContain('Noopencardtolist.');

    const none = await pagesOf(reportInput([workItem(1, { title: 'Alone' })], { snapshot: { iterations: [] } }));
    expect(none.pages).toHaveLength(2);
    expect(none.pages[0]).toContain('Noiterationsinthisproject.');
    expect(none.pages[1]).toContain('ThereisnoRoadmap');
    expect(none.pages[1]).toContain('Alone');

    const input = reportInput(reportItems(2, 8, 8));
    const { fields } = input.ctx.profile;
    const uncounted = { ...input.ctx.profile, fields: { ...fields, points: null } };
    const items = [...input.ctx.byId.values()].map((it) => ({ ...it, points: null }));
    const counted = await pagesOf(reportInput(items, { profile: uncounted }));
    expect(counted.pages[0]).toMatch(/\d+itemsleft/);
    expect(counted.pages.join('')).not.toContain('Points');
  });
});
