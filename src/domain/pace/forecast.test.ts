import { describe, expect, it, vi } from 'vitest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { MapModel } from '../mapModel';
import { forecastFrom, type Boundary, type ForecastPlan } from './forecast';
import type { PaceInput } from './input';

vi.stubEnv('TZ', 'UTC');

describe('forecastFrom', () => {
  const boundary = (label: string, iso: string): Boundary => ({
    label,
    at: Date.parse(iso),
    instant: iso,
    sprint: null,
  });
  const plan: ForecastPlan = {
    boundaries: [
      boundary('Start of Sprint 1', '2026-11-02T00:00:00Z'),
      boundary('Start of Sprint 2', '2026-11-16T00:00:00Z'),
      boundary('Now', '2026-12-20T09:00:00Z'),
    ],
    sample: [],
  };
  const input = {
    model: { columns: [], groups: [], groupLevel: 0, cardLevel: 0 } as unknown as MapModel,
    profile: { blocked_states: [], levels: [{ name: 'Stories', types: ['Story'] }], fields: { points: 'Points' } },
    links: { preds: new Map(), succs: new Map() },
    asOf: '2026-12-20T09:00:00Z',
    calendar: { working_days: [], days_off: [] },
    sprint: 0,
    usePoints: true,
    visible: () => true,
  } as unknown as PaceInput;
  const story = {
    id: 1,
    title: 't',
    item_type: 'Story',
    state: 'New',
    state_category: 'proposed' as const,
    points: 5,
    iteration: 'P',
    parent: null,
    blocked_flag: false,
  };
  /** `counts[n]` stories at boundary n. */
  const answer = (counts: number[]): HistoryResult => ({
    snapshots: plan.boundaries.map((b, n) => ({
      instant: b.instant,
      past: b.label !== 'Now',
      items: Array.from({ length: counts[n] ?? 0 }, (_, k) => ({ ...story, id: k + 1 })),
      predecessors: [],
      dependencies: [],
    })),
    future: [],
    warnings: [],
  });

  it('says history is missing instead of a rise from 0 when only now holds items', () => {
    expect(forecastFrom(input, plan, answer([0, 0, 3]))).toEqual({
      note: 'No history before 20 Dec: the forecast needs past sprints.',
    });
  });

  it('draws as before once a past boundary holds items', () => {
    const d = forecastFrom(input, plan, answer([0, 2, 3]));
    expect('note' in d ? d.note : 'drawn').toBe('drawn');
    expect(forecastFrom(input, plan, answer([0, 0, 0]))).toEqual({ note: 'No story points in the backlog history.' });
  });
});
