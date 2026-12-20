import { describe, expect, it } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import { canonical } from './burndown';
import { cumulativeFlowSeries, flowOf, flowTotal, flowWip } from './cumulativeFlow';

const item = (id: number, state_category: HistoryItem['state_category'], points: number | null): HistoryItem => ({
  id,
  title: `Item ${id}`,
  item_type: 'Story',
  state: 'S',
  state_category,
  points,
  iteration: 'P\\S',
  parent: null,
  blocked_flag: false,
});
const snap = (instant: string, items: HistoryItem[]): HistorySnapshot => ({
  instant,
  past: true,
  items,
  predecessors: [],
  dependencies: [],
});

describe('cumulative flow', () => {
  it('sums points per category, leaving out removed and hidden cards', () => {
    const s = snap('x', [
      item(1, 'completed', 3),
      item(2, 'in_progress', 5),
      item(3, 'resolved', 2),
      item(4, 'proposed', 8),
      item(5, 'proposed', null),
      item(6, 'removed', 13),
      item(7, 'proposed', 21),
    ]);
    const f = flowOf(s, (it) => it.id !== 7);
    expect(f).toEqual({ completed: 3, resolved: 2, in_progress: 5, proposed: 8 });
    expect(flowTotal(f)).toBe(18);
    expect(flowWip(f)).toBe(7);
  });

  it('follows the burndown axis: a day per point, the running day as of now, days to come empty', () => {
    // Mon 5 to Wed 7 January 2026 in local time; now is Tuesday noon.
    const bounds = [5, 6, 7, 8].map((d) => new Date(2026, 0, d));
    const nowMs = new Date(2026, 0, 6, 12).getTime();
    const plan = { bounds, nowMs, nowInstant: canonical(new Date(nowMs)) };
    const at = (b: number, items: HistoryItem[]) => snap(canonical(bounds[b] as Date), items);
    const snaps = [
      at(0, [item(1, 'proposed', 4)]),
      at(1, [item(1, 'in_progress', 4)]),
      snap(plan.nowInstant, [item(1, 'completed', 4)]),
    ];
    const working = [true, true, true];
    const all = cumulativeFlowSeries(plan, snaps, () => true, { working, only: false });
    expect(all.map((p) => p.label)).toEqual(['Start', 'Mon 5 Jan', 'Tue 6 Jan', 'Wed 7 Jan']);
    expect(all.map((p) => p.flow?.completed ?? null)).toEqual([0, 0, 4, null]);
    expect(all.map((p) => p.flow?.proposed ?? null)).toEqual([4, 0, 0, null]);
    expect(all.map((p) => p.sofar)).toEqual([false, false, true, false]);
  });
});
