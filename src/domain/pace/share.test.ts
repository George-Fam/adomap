import { describe, expect, it } from 'vitest';
import type { AppError } from '../../api/generated/AppError';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import { isAppError } from '../../api/client';
import { isUnder, narrowSnapshot, shareHistory } from './share';

const T1 = '2026-03-02T00:00:00Z';
const T2 = '2026-03-03T00:00:00Z';
const T3 = '2026-03-16T00:00:00Z';
const NOW = '2026-03-20T09:00:00Z';
const LATER = '2026-03-30T00:00:00Z';

const item = (id: number, iteration: string): HistoryItem => ({
  id,
  title: `t${id}`,
  item_type: 'Story',
  state: 'Active',
  state_category: 'in_progress',
  points: id,
  iteration,
  parent: null,
  blocked_flag: false,
});

/**
 * A synthetic server: at every instant, items 1-6 match the query (in sprints S1, S1\Sub, S2, or the
 * backlog), item 7 does not (another type), item 8 sits in S2 from T3 on. Dependencies: 3 -> 1,
 * 7 -> 2, 4 -> 3, 1 -> 5, 6 -> 7. Answers each request as the server does, from this table.
 */
function table(instant: string): { selected: HistoryItem[]; all: HistoryItem[]; deps: [number, number][] } {
  const selected = [
    item(1, 'Atlas\\S1'),
    item(2, 'Atlas\\s1\\Sub'),
    item(3, 'Atlas\\S2'),
    item(4, 'Atlas'),
    item(5, 'Atlas\\S10'),
    item(6, 'Atlas\\S2'),
    ...(instant >= T3 ? [item(8, 'Atlas\\S1')] : []),
  ];
  const deps: [number, number][] = [
    [3, 1],
    [7, 2],
    [4, 3],
    [1, 5],
    [6, 7],
  ];
  return { selected, all: [...selected, item(7, 'Atlas\\S1')], deps };
}

function serverSnapshot(instant: string, iteration: string | null): HistorySnapshot {
  const { selected, all, deps } = table(instant);
  const items = selected.filter((it) => iteration === null || isUnder(it.iteration, iteration));
  const kept = new Set(items.map((i) => i.id));
  const outside = [...new Set(deps.filter(([, s]) => kept.has(s)).map(([p]) => p))].filter((p) => !kept.has(p));
  const shown = new Set([...kept, ...outside]);
  return {
    instant,
    past: instant !== NOW,
    items,
    predecessors: all.filter((it) => outside.includes(it.id)),
    dependencies: deps
      .filter(([p, s]) => shown.has(p) && shown.has(s))
      .map(([predecessor, successor]) => ({ predecessor, successor })),
  };
}

function serve(request: HistoryRequest): HistoryResult {
  return {
    snapshots: request.instants.filter((i) => i <= NOW).map((i) => serverSnapshot(i, request.iteration)),
    future: request.instants.filter((i) => i > NOW),
    warnings: ['w'],
  };
}

/** Arrays in id order: the server's order is its own. */
function normal(r: HistoryResult | AppError): unknown {
  if (isAppError(r)) return r;
  const byId = <T extends { id: number }>(xs: T[]) => [...xs].sort((a, b) => a.id - b.id);
  return {
    ...r,
    snapshots: r.snapshots.map((s) => ({
      ...s,
      items: byId(s.items),
      predecessors: byId(s.predecessors),
      dependencies: [...s.dependencies].sort((a, b) => a.successor - b.successor || a.predecessor - b.predecessor),
    })),
  };
}

describe('narrowSnapshot', () => {
  it("gives what the server answers for a sprint, from the backlog's snapshot", () => {
    for (const iteration of ['Atlas\\S1', 'atlas\\S2', 'Atlas\\S1\\Sub', 'Atlas\\S3']) {
      for (const instant of [T1, T3]) {
        const narrowed = narrowSnapshot(serverSnapshot(instant, null), iteration);
        const direct = serverSnapshot(instant, iteration);
        expect(normal({ snapshots: [narrowed], future: [], warnings: [] })).toEqual(
          normal({ snapshots: [direct], future: [], warnings: [] }),
        );
      }
    }
    // S10 is not under S1; the parent path is.
    expect([isUnder('Atlas\\S10', 'Atlas\\S1'), isUnder('Atlas\\S1\\Sub', 'atlas\\s1')]).toEqual([false, true]);
  });
});

describe('shareHistory', () => {
  const sprint = (iteration: string, instants: string[]): HistoryRequest => ({ instants, iteration });

  it('asks the server only for the instants the backlog request does not, with the same answers', async () => {
    const sent: HistoryRequest[] = [];
    const history = shareHistory(async (r) => {
      sent.push(r);
      return serve(r);
    });
    const s1 = sprint('Atlas\\S1', [T1, T2, T3]);
    const s2 = sprint('Atlas\\S2', [T3, NOW, LATER]);
    const backlog = { instants: [T1, T3, NOW], iteration: null };
    const [a, b, c, again] = await Promise.all([history(s1), history(s2), history(backlog), history(s1)]);
    expect(sent).toEqual([backlog, sprint('Atlas\\S1', [T2]), sprint('Atlas\\S2', [LATER])]);
    expect(normal(a)).toEqual(normal(serve(s1)));
    expect(normal(b)).toEqual(normal(serve(s2)));
    expect(c).toEqual(serve(backlog));
    expect(again).toBe(a);
    // Asked later, all from the backlog: nothing sent.
    const s1Ends = sprint('Atlas\\S1', [T1, T3]);
    expect(normal(await history(s1Ends))).toEqual(normal(serve(s1Ends)));
    expect(sent).toHaveLength(3);
  });

  it('asks for the instants itself when the backlog request fails, and keeps no failure', async () => {
    const sent: HistoryRequest[] = [];
    let fail = true;
    const history = shareHistory(async (r) => {
      sent.push(r);
      return r.iteration === null && fail ? { code: 'network', message: 'down' } : serve(r);
    });
    const s1 = sprint('Atlas\\S1', [T1, T2]);
    const backlog = { instants: [T1], iteration: null };
    const [a, c] = await Promise.all([history(s1), history(backlog)]);
    expect(isAppError(c)).toBe(true);
    expect(normal(a)).toEqual(normal(serve(s1)));
    expect(sent).toEqual([backlog, sprint('Atlas\\S1', [T2]), sprint('Atlas\\S1', [T1])]);
    fail = false;
    expect(await history(backlog)).toEqual(serve(backlog));
  });
});
