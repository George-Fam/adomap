import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../api/generated/WorkItem';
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

  it.each([
    ['Europe/Paris', '2026-01-14T23:00:00Z'],
    ['Pacific/Pago_Pago', '2026-01-15T11:00:00Z'],
  ])('isLate: a target set as local midnight is that local day in %s', (tz, target) => {
    vi.stubEnv('TZ', tz);
    const it = { target, state_category: 'in_progress' } as WorkItem;
    expect(isLate(it, local(2026, 1, 15, 23, 30))).toBe(false);
    expect(isLate(it, local(2026, 1, 16, 0, 30))).toBe(true);
  });
});
