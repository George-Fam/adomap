import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../api/generated/WorkItem';
import { ruleLateTarget, type AttentionInput } from '../views/attention/model';
import { columnEnd, isCurrent, isFinished } from './sprints';
import { isLate } from './workspace';

const ZONES = ['America/Los_Angeles', 'Asia/Tokyo'];
afterEach(() => vi.unstubAllEnvs());

/** A local wall-clock instant, in the zone set by the test. */
const local = (y: number, mo: number, d: number, h = 0, mi = 0): string => new Date(y, mo - 1, d, h, mi).toISOString();

describe('finish and target dates are whole local days', () => {
  it.each(ZONES)('columnEnd: the sprint runs to the next local midnight in %s', (tz) => {
    vi.stubEnv('TZ', tz);
    const c = { path: 'P\\S', name: 'S', start: '2026-01-01T00:00:00Z', finish: '2026-01-15T00:00:00Z' };
    expect(new Date(columnEnd(c) as number).toISOString()).toBe(local(2026, 1, 16));
    expect(isCurrent(c, local(2026, 1, 15, 23, 30))).toBe(true);
    expect(isFinished(c, local(2026, 1, 15, 23, 30))).toBe(false);
    expect(isFinished(c, local(2026, 1, 16))).toBe(true);
  });

  it.each(ZONES)('isLate: a card due today is not late until the local day is over in %s', (tz) => {
    vi.stubEnv('TZ', tz);
    const it = { target: '2026-01-15T00:00:00Z', state_category: 'in_progress' } as WorkItem;
    expect(isLate(it, local(2026, 1, 15, 23, 30))).toBe(false);
    expect(isLate(it, local(2026, 1, 16, 0, 30))).toBe(true);
  });

  it.each(ZONES)('ruleLateTarget: flags a target only once its local day is over in %s', (tz) => {
    vi.stubEnv('TZ', tz);
    const items = [{ id: 1, target: '2026-01-15T00:00:00Z', state_category: 'in_progress' }] as WorkItem[];
    const hits = (asOf: string) => ruleLateTarget({ items, asOf } as unknown as AttentionInput);
    expect(hits(local(2026, 1, 15, 23, 30))).toEqual([]);
    expect(hits(local(2026, 1, 16, 0, 30))).toMatchObject([{ id: 1, detail: 'target passed 1 days ago' }]);
  });
});
