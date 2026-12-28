import { describe, expect, it } from 'vitest';
import { appError } from '../../api/client';
import { localDayStart } from '../../domain/sprints';
import { dayText, partsOf } from '../../domain/dates';
import { ASSIGNEE, OWNER, reportInput, reportItems } from '../../testing/reportProject';
import { decisions } from '../overview/decisions';
import { forecastNow } from '../overview/forecastLines';
import { overviewSignals } from '../overview/model';
import { newMark } from '../overview/reading';
import { plural } from '../shared/format';
import { buildReport, withoutPeople } from './data';

const OVERLAY = { wiql_filter: '', area_path: '', hidden_types: [], hidden_states: [] };

describe('the numbers of the report', () => {
  it('are those of the Overview', async () => {
    const input = reportInput(reportItems(8, 8, 8));
    const { ctx } = input;
    const { data } = await buildReport(input);
    const s = overviewSignals(ctx);
    const { outcome } = forecastNow(ctx);
    if (outcome.kind !== 'date') throw new Error(outcome.kind);
    expect(data.figures.slice(1, 6).map((f) => f.value)).toEqual([
      ...[s.heldUp, s.late, s.stale].map((x) =>
        x.off !== null ? 'Unknown' : x.count === 0 ? 'None' : plural(x.count, 'item'),
      ),
      `${Math.round((100 * s.done.done) / s.done.count)}%`,
      dayText(partsOf(new Date(localDayStart(outcome.day) ?? 0))),
    ]);
    expect(s.heldUp.count).toBe(2);
    const top = decisions(ctx, {}, input.now);
    expect(data.decisions.rows.map((r) => r.id)).toEqual(top.rows.map((r) => r.item.id));
    expect(data.decisions.note).toBe(`top 5 of ${top.total}`);
  });

  it('stay the same without people, and no name is left in the data', async () => {
    const { data } = await buildReport(reportInput(reportItems(8, 8, 8)));
    const bare = withoutPeople(data);
    const names = new RegExp(`${ASSIGNEE}|${OWNER}`);
    expect(JSON.stringify(data)).toMatch(names);
    expect(JSON.stringify(bare)).not.toMatch(names);
    expect(bare.figures).toEqual(data.figures);
    expect(bare.items.rows.map((r) => r.id)).toEqual(data.items.rows.map((r) => r.id));
  });

  it('list the open cards that match the filters, and name the filters but not a search', async () => {
    const input = reportInput(reportItems(8, 8, 8));
    const { data } = await buildReport({ ...input, filters: { ...input.filters, query: 'held', readyOnly: true } });
    expect(data.items.rows.map((r) => r.title)).toEqual(['Held']);
    expect(data.items.note).toMatch(/^Open cards at the level Stories\. Filters: ready only, a search\./);
  });

  it('say what changed only with a reading to compare with', async () => {
    const before = reportInput(reportItems(8, 8, 8));
    const items = [...before.ctx.byId.values()].map((it) =>
      it.title === 'Held' ? { ...it, state: 'Closed', state_category: 'completed' as const } : it,
    );
    const now = reportInput(items);
    const mark = newMark(before.ctx, OVERLAY, new Date(before.now));
    const { data } = await buildReport({ ...now, reading: { overlay: OVERLAY, loaded: { canKeep: true, mark } } });
    expect(data.changes?.lines[0]).toMatch(/^1 finished: #\d+ Held$/);
    expect(
      (await buildReport({ ...now, reading: { overlay: OVERLAY, loaded: { canKeep: true, mark: null } } })).data
        .changes,
    ).toBeNull();
    expect((await buildReport(now)).data.changes).toBeNull();
  });

  it('say so when the history cannot be loaded', async () => {
    const input = reportInput(reportItems(8, 8, 8));
    const { data, missing } = await buildReport({
      ...input,
      history: () => Promise.resolve(appError('network', 'Down')),
    });
    expect(data.figures[0]?.value).toBe('Unknown');
    expect(data.figures[5]?.value).toBe('Unknown');
    expect(data.forecast.lines[0]).toMatch(/^No forecast: the history of the project could not be read/);
    expect(data.reading.join(' ')).toContain('the sprint pace, the sprint burndown, the forecast.');
    // The reason can name a server: it is for the person who exports, and not in the file.
    expect(missing).toEqual({ sprint: true, forecast: true, why: 'Down' });
    expect(JSON.stringify(data)).not.toMatch(/Down|Refresh/);
  });
});
