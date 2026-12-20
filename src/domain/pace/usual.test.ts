import { describe, expect, it, vi } from 'vitest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { MapColumn, MapModel } from '../mapModel';
import type { BurndownPoint } from './burndown';
import type { PaceInput } from './input';
import { median, shareAt, usualBand, usualCurve, usualFrom, usualPlan, usualSentence, usualStatus } from './usual';

// Fixtures are UTC instants; the zone rules are tested in src/domain/sprints.test.ts.
vi.stubEnv('TZ', 'UTC');

/** A burndown point `x` with `left` open points (null: not reached). */
const pt = (x: number, left: number | null, o: Partial<BurndownPoint> = {}): BurndownPoint => ({
  x,
  boundary: x,
  label: x === 0 ? 'Start' : `Day ${x}`,
  day: null,
  title: '',
  off: false,
  folded: 0,
  sofar: false,
  remaining: left === null ? null : { ready: left, progress: 0, blocked: 0 },
  events: null,
  ideal: 1,
  ...o,
});
const curve = (lefts: number[]) =>
  usualCurve(
    { index: 0, name: 'S' },
    lefts.map((l, x) => pt(x, l)),
  );

describe('usualCurve', () => {
  it('scales a finished sprint to the share elapsed and the share of its start left', () => {
    expect(curve([20, 15, 10, 0])?.points).toEqual([
      { f: 0, share: 1 },
      { f: 1 / 3, share: 0.75 },
      { f: 2 / 3, share: 0.5 },
      { f: 1, share: 0 },
    ]);
  });

  it('has no curve without history: a point not reached, or nothing open at the start', () => {
    expect(usualCurve({ index: 0, name: 'S' }, [pt(0, 10), pt(1, null)])).toBeNull();
    expect(curve([0, 0, 0])).toBeNull();
    expect(curve([10])).toBeNull();
  });
});

describe('usualBand', () => {
  it('reads sprints of any length at the same share elapsed, linearly between their points', () => {
    const short = curve([10, 5, 0]);
    const long = curve([8, 8, 6, 2, 0]);
    if (!short || !long) throw new Error('synthetic curves');
    expect(shareAt(short, 0.25)).toBe(0.75);
    expect(shareAt(long, 0.5)).toBe(0.75);
    expect(usualBand([short, long], [0, 0.5, 1])).toEqual([
      { f: 0, median: 1, low: 1, high: 1 },
      { f: 0.5, median: 0.625, low: 0.5, high: 0.75 },
      { f: 1, median: 0, low: 0, high: 0 },
    ]);
  });

  it('takes the middle value, or the mean of the two middle ones', () => {
    expect(median([3, 1, 2])).toBe(2);
    expect(median([4, 1, 3, 2])).toBe(2.5);
  });
});

describe('usualStatus', () => {
  const band = [0, 0.25, 0.5, 0.75, 1].map((f) => ({ f, median: 1 - f, low: 1 - f - 0.1, high: 1 - f + 0.1 }));

  it('is behind or ahead beyond 10 points of the median, on the usual pace within them', () => {
    const at = (left: number) =>
      usualStatus([pt(0, 20), pt(1, 18), pt(2, left), pt(3, null), pt(4, null)], band, false);
    expect(at(15)).toMatchObject({ pace: 'behind', day: 2, usual: 0.5, now: 0.75 });
    expect(usualSentence(at(15) as never)).toBe('Behind our usual pace on day 2 (usual: 50% left, now: 75%).');
    expect(usualSentence(at(7) as never)).toBe('Ahead of our usual pace on day 2 (usual: 50% left, now: 35%).');
    expect(usualSentence(at(11) as never)).toBe('On our usual pace on day 2 (usual: 50% left, now: 55%).');
    expect(at(12)?.pace).toBe('on');
    expect(at(12.2)?.pace).toBe('behind');
    expect(at(8)?.pace).toBe('on');
    expect(at(7.8)?.pace).toBe('ahead');
  });

  it('follows the median, not the band, which reaches 0% left when one sprint finished everything', () => {
    const wide = band.map((b) => ({ ...b, median: b.f === 1 ? 0.28 : b.median, low: 0, high: 1 }));
    const done = [pt(0, 20), pt(1, 15), pt(2, 10), pt(3, 5), pt(4, 0)];
    expect(usualStatus(done, wide, false)).toMatchObject({ pace: 'ahead', usual: 0.28, now: 0 });
    expect(usualStatus(done, wide, false)?.label).toBe('Ahead of our usual pace');
  });

  it('names working days, a day not over, and the end of a finished sprint', () => {
    const running = [pt(0, 20), pt(1, 18, { sofar: true }), pt(2, null), pt(3, null), pt(4, null)];
    expect(usualStatus(running, band, true)?.rest).toBe('on working day 1 so far (usual: 75% left, now: 90%)');
    const done = [pt(0, 20), pt(1, 15), pt(2, 10), pt(3, 5), pt(4, 4)];
    expect(usualStatus(done, band, false)?.rest).toBe('at the end (usual: 0% left, this sprint: 20%)');
  });

  it('measures the share left against the sprint start, not the first point', () => {
    // The first working day starts with 28 open points, the sprint with 31.
    const work = [pt(0, 28), pt(1, 24), pt(2, 20), pt(3, null), pt(4, null)];
    const all = [pt(0, 31), pt(1, 28), pt(2, 24), pt(3, 20), pt(4, null)];
    const low = [0, 0.25, 0.5, 0.75, 1].map((f) => ({ f, median: 0.5, low: 0.4, high: 0.6 }));
    expect(usualStatus(work, low, true, 31)?.now).toBeCloseTo(20 / 31);
    expect(usualStatus(all, low, false, 31)?.now).toBeCloseTo(20 / 31);
    expect(usualStatus(work, low, true)?.now).toBeCloseTo(20 / 28);
  });

  it('says nothing before the end of the first day or without points at the start', () => {
    expect(usualStatus([pt(0, 20), pt(1, null)], band, false)).toBeNull();
    expect(usualStatus([pt(0, 0), pt(1, 0)], band, false)).toBeNull();
  });
});

describe('usualPlan and usualFrom', () => {
  const profile = {
    blocked_states: [],
    levels: [
      { name: 'Features', types: ['Feature'] },
      { name: 'Stories', types: ['Story'] },
    ],
    fields: { points: 'Points' },
  } as unknown as Profile;
  const DAY = 86_400_000;
  // Sprint k: two weeks from Monday 5 Jan 2026, Monday to Friday of the second week included.
  const start = (k: number): number => Date.parse('2026-01-05T00:00:00Z') + (k - 1) * 14 * DAY;
  const iso = (ms: number): string => new Date(ms).toISOString();
  const col = (k: number): MapColumn => ({
    path: `P\\Sprint ${k}`,
    name: `Sprint ${k}`,
    start: iso(start(k)),
    finish: iso(start(k) + 11 * DAY),
  });
  const columns = Array.from({ length: 9 }, (_, k) => col(k + 1));
  const input = (sprint: number): PaceInput => ({
    model: { columns, groups: [], groupLevel: 0, cardLevel: 1, waves: null, cycles: [], edges: [] } as MapModel,
    profile,
    links: { preds: new Map(), succs: new Map() } as unknown as PaceInput['links'],
    asOf: iso(start(9) + 2 * DAY),
    calendar: { working_days: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday'], days_off: [] },
    sprint,
    usePoints: true,
    visible: () => true,
  });
  /** One 10-point story per sprint, closed at noon on the given day of its sprint (0: its first day). */
  const answer = (k: number, closedDay: number, instants: readonly string[]): HistorySnapshot[] =>
    instants.map((instant) => ({
      instant,
      past: true,
      items: [
        {
          id: k,
          title: `Story ${k}`,
          item_type: 'Story',
          state: 'x',
          state_category: Date.parse(instant) >= start(k) + (closedDay + 0.5) * DAY ? 'completed' : 'proposed',
          points: 10,
          iteration: `P\\Sprint ${k}`,
          parent: null,
          blocked_flag: false,
        },
      ],
      predecessors: [],
      dependencies: [],
    }));

  it('reads the last six sprints finished before the selected one, one request per sprint', () => {
    const sources = usualPlan(input(7));
    expect(sources.map((s) => s.name)).toEqual([
      'Sprint 2',
      'Sprint 3',
      'Sprint 4',
      'Sprint 5',
      'Sprint 6',
      'Sprint 7',
    ]);
    for (const s of sources) expect(s.plan.request.instants).toHaveLength(13);
    expect(usualPlan(input(1)).map((s) => s.name)).toEqual(['Sprint 1']);
    expect(usualPlan({ ...input(7), usePoints: false })).toEqual([]);
  });

  it('measures the share elapsed over working days with "working days only"', () => {
    const sources = usualPlan(input(3));
    // Each sprint closes its story on Friday of its first week (day 4).
    const answers = sources.map((s) => answer(s.index + 1, 4, s.plan.request.instants));
    // The selected sprint's own axis: 11 points working days only (start + 10 days), 13 all days.
    const all = Array.from({ length: 13 }, (_, x) => pt(x, null));
    const work = Array.from({ length: 11 }, (_, x) => pt(x, null));
    const a = usualFrom(input(3), sources, answers, all, false, 10);
    const w = usualFrom(input(3), sources, answers, work, true, 10);
    if ('note' in a || 'note' in w) throw new Error('three sprints with history');
    // All days: closed at the end of day 5 of 12, so 5/12 elapsed; working days: 5 of 10.
    expect(a.curves[0]?.points.find((p) => p.share === 0)?.f).toBeCloseTo(5 / 12);
    expect(w.curves[0]?.points.find((p) => p.share === 0)?.f).toBe(0.5);
    expect(w.band[5]).toEqual({ f: 0.5, median: 0, low: 0, high: 0 });
    expect(w.band[4]).toEqual({ f: 0.4, median: 1, low: 1, high: 1 });
  });

  it('has a note instead of a band with fewer than two finished sprints with history', () => {
    const sources = usualPlan(input(3));
    const one = [answer(1, 4, sources[0]?.plan.request.instants ?? []), null];
    expect(usualFrom(input(3), sources, one, [pt(0, 5), pt(1, 5)], false, 5)).toEqual({
      note: 'No usual sprint: it needs 2 finished sprints with history; there is 1.',
    });
  });
});
