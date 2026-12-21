import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import { isAppError } from '../../api/client';
import { day } from './forecast';
import type { HistoryLoad } from './share';

export function emptyBefore(request: HistoryRequest, result: HistoryResult): { empty: string[]; since: string } | null {
  const byInstant = new Map(result.snapshots.map((snap) => [snap.instant, snap]));
  const empty: string[] = [];
  for (const instant of request.instants) {
    const snap = byInstant.get(instant);
    if (!snap || empty.includes(instant)) continue;
    if (snap.items.length > 0) return empty.length > 0 ? { empty, since: instant } : null;
    empty.push(instant);
  }
  return null;
}

async function backlogEmpty(load: HistoryLoad, instants: string[]): Promise<boolean> {
  const answer = await load({ instants, iteration: null });
  if (isAppError(answer)) return false;
  const byInstant = new Map(answer.snapshots.map((snap) => [snap.instant, snap]));
  return instants.every((i) => byInstant.get(i)?.items.length === 0);
}

export interface NoHistory {
  note: string;
  snapshots: HistorySnapshot[] | null;
}

// Distinguish a new or imported project from a sprint planned late by checking whether the whole backlog was also empty.
export async function noHistoryNote(
  load: HistoryLoad,
  request: HistoryRequest,
  result: HistoryResult,
  nowMs: number,
): Promise<NoHistory | null> {
  const gap = emptyBefore(request, result);
  if (!gap) return null;
  // Probe the last empty instant alone first so a non-empty backlog exits in one request.
  const last = gap.empty.slice(-1);
  const rest = gap.empty.slice(0, -1);
  if (!(await backlogEmpty(load, last))) return null;
  if (rest.length > 0 && !(await backlogEmpty(load, rest))) return null;
  const note = `No history before ${day(Date.parse(gap.since), nowMs)}.`;
  const partial = request.instants.at(-1) !== gap.since;
  return { note, snapshots: partial ? result.snapshots.filter((x) => !gap.empty.includes(x.instant)) : null };
}
