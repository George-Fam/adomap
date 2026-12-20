import { describe, expect, it, vi } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { emptyBefore, noHistoryNote } from './noHistory';
import type { HistoryLoad } from './share';

vi.stubEnv('TZ', 'UTC');

const D1 = '2026-12-14T00:00:00Z';
const D2 = '2026-12-15T00:00:00Z';
const D3 = '2026-12-16T00:00:00Z';
const NOW = '2026-12-16T09:00:00Z';
const SPRINT: HistoryRequest = { instants: [D1, D2, D3, NOW], iteration: 'Atlas\\Sprint 9' };

const story = (id: number): HistoryItem => ({
  id,
  title: `t${id}`,
  item_type: 'Story',
  state: 'New',
  state_category: 'proposed',
  points: 3,
  iteration: 'Atlas\\Sprint 9',
  parent: null,
  blocked_flag: false,
});

/** An answer with `counts[n]` items at the n-th instant of `instants`. */
function answer(instants: string[], counts: number[]): HistoryResult {
  return {
    snapshots: instants.map((instant, n) => ({
      instant,
      past: instant !== NOW,
      items: Array.from({ length: counts[n] ?? 0 }, (_, k) => story(k + 1)),
      predecessors: [],
      dependencies: [],
    })),
    future: [],
    warnings: [],
  };
}

/** A whole backlog with `count` items at every instant; the requests it got. */
function backlog(count: number): { load: HistoryLoad; asked: HistoryRequest[] } {
  const asked: HistoryRequest[] = [];
  const load: HistoryLoad = (request) => {
    asked.push(request);
    return Promise.resolve(
      answer(
        request.instants,
        request.instants.map(() => count),
      ),
    );
  };
  return { load, asked };
}

describe('emptyBefore', () => {
  it('names the empty instants before the first one that holds items', () => {
    expect(emptyBefore(SPRINT, answer(SPRINT.instants, [0, 0, 0, 4]))).toEqual({ empty: [D1, D2, D3], since: NOW });
    expect(emptyBefore(SPRINT, answer(SPRINT.instants, [0, 2, 0, 4]))).toEqual({ empty: [D1], since: D2 });
  });

  it('is null when the first instant holds items, or none does', () => {
    expect(emptyBefore(SPRINT, answer(SPRINT.instants, [1, 0, 0, 4]))).toBeNull();
    expect(emptyBefore(SPRINT, answer(SPRINT.instants, [0, 0, 0, 0]))).toBeNull();
    const one: HistoryRequest = { instants: [NOW], iteration: SPRINT.iteration };
    expect(emptyBefore(one, answer(one.instants, [4]))).toBeNull();
  });
});

describe('noHistoryNote', () => {
  it('says history is missing when the whole backlog was empty at every empty instant', async () => {
    const { load, asked } = backlog(0);
    const note = await noHistoryNote(load, SPRINT, answer(SPRINT.instants, [0, 0, 0, 4]), Date.parse(NOW));
    // The history starts at the last instant asked: the note alone.
    expect(note).toEqual({ note: 'No history before 16 Dec.', snapshots: null });
    // The last empty instant first, then the others.
    expect(asked).toEqual([
      { instants: [D3], iteration: null },
      { instants: [D1, D2], iteration: null },
    ]);
    // Items from a day boundary on: no history before that day.
    const since = await noHistoryNote(load, SPRINT, answer(SPRINT.instants, [0, 3, 3, 4]), Date.parse(NOW));
    // Partway through: the answer from the first instant with items, for the partial chart.
    expect(since?.note).toBe('No history before 15 Dec.');
    expect(since?.snapshots?.map((x) => x.instant)).toEqual([D2, D3, NOW]);
  });

  it('draws a sprint planned late, asking the backlog at its last empty instant only', async () => {
    const { load, asked } = backlog(5);
    expect(await noHistoryNote(load, SPRINT, answer(SPRINT.instants, [0, 0, 0, 4]), Date.parse(NOW))).toBeNull();
    expect(asked).toEqual([{ instants: [D3], iteration: null }]);
  });

  it('asks nothing when the sprint has history, and draws when the backlog answer fails', async () => {
    const { load, asked } = backlog(0);
    expect(await noHistoryNote(load, SPRINT, answer(SPRINT.instants, [3, 3, 3, 4]), Date.parse(NOW))).toBeNull();
    expect(asked).toEqual([]);
    const failing: HistoryLoad = () => Promise.resolve({ code: 'network', message: 'down' });
    expect(await noHistoryNote(failing, SPRINT, answer(SPRINT.instants, [0, 0, 0, 4]), Date.parse(NOW))).toBeNull();
  });
});
