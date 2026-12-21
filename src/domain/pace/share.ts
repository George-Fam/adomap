import type { AppError } from '../../api/generated/AppError';
import type { HistoryRequest } from '../../api/generated/HistoryRequest';
import type { HistoryResult } from '../../api/generated/HistoryResult';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import { isAppError } from '../../api/client';

export type HistoryLoad = (request: HistoryRequest) => Promise<HistoryResult | AppError>;

// Matches Azure DevOps WIQL UNDER semantics (case-insensitive, backslash-delimited).
export function isUnder(path: string, iteration: string): boolean {
  const p = path.toLowerCase();
  const i = iteration.toLowerCase();
  return p === i || p.startsWith(`${i}\\`);
}

export function narrowSnapshot(backlog: HistorySnapshot, iteration: string): HistorySnapshot {
  const items = backlog.items.filter((it) => isUnder(it.iteration, iteration));
  const kept = new Set(items.map((it) => it.id));
  const known = new Map([...backlog.items, ...backlog.predecessors].map((it) => [it.id, it]));
  const outside = new Set<number>();
  for (const d of backlog.dependencies) {
    if (kept.has(d.successor) && !kept.has(d.predecessor) && known.has(d.predecessor)) outside.add(d.predecessor);
  }
  const predecessors = [...outside].flatMap((id) => known.get(id) ?? []);
  const shown = (id: number): boolean => kept.has(id) || outside.has(id);
  const dependencies = backlog.dependencies.filter((d) => shown(d.predecessor) && shown(d.successor));
  return { instant: backlog.instant, past: backlog.past, items, predecessors, dependencies };
}

const CANONICAL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

interface Backlog {
  instants: ReadonlySet<string>;
  answer: Promise<HistoryResult | AppError>;
}

// Batches same-task requests via microtask (whole-backlog first so sprint requests can narrow them) and never caches failed loads.
export function shareHistory(load: HistoryLoad): HistoryLoad {
  const answers = new Map<string, Promise<HistoryResult | AppError>>();
  const backlogs: Backlog[] = [];
  let queue: { request: HistoryRequest; resolve: (r: Promise<HistoryResult | AppError>) => void }[] = [];

  const flush = (): void => {
    const batch = queue;
    queue = [];
    for (const q of batch) {
      if (q.request.iteration !== null) continue;
      const entry: Backlog = { instants: new Set(q.request.instants), answer: load(q.request) };
      backlogs.push(entry);
      void entry.answer.then((r) => {
        if (isAppError(r)) backlogs.splice(backlogs.indexOf(entry), 1);
      });
      q.resolve(entry.answer);
    }
    for (const q of batch) {
      const iteration = q.request.iteration;
      if (iteration !== null) q.resolve(narrowed(load, backlogs, q.request, iteration));
    }
  };

  return (request) => {
    const key = JSON.stringify([request.iteration, request.instants]);
    let answer = answers.get(key);
    if (!answer) {
      answer = new Promise<HistoryResult | AppError>((resolve) => {
        queue.push({ request, resolve });
        if (queue.length === 1) queueMicrotask(flush);
      }).then((r) => {
        if (isAppError(r)) answers.delete(key);
        return r;
      });
      answers.set(key, answer);
    }
    return answer;
  };
}

async function narrowed(
  load: HistoryLoad,
  backlogs: readonly Backlog[],
  request: HistoryRequest,
  iteration: string,
): Promise<HistoryResult | AppError> {
  const from = new Map<string, Promise<HistoryResult | AppError>>();
  // History answers key snapshots by canonical instant, so non-canonical requests cannot be shared.
  if (!request.instants.every((i) => CANONICAL.test(i))) return load(request);
  for (const instant of request.instants) {
    const b = backlogs.find((x) => x.instants.has(instant));
    if (b) from.set(instant, b.answer);
  }
  if (from.size === 0) return load(request);
  const own = request.instants.filter((i) => !from.has(i));
  const [mine, shared] = await Promise.all([
    own.length > 0 ? load({ instants: own, iteration }) : null,
    Promise.all([...from].map(async ([instant, answer]) => [instant, await answer] as const)),
  ]);
  if (isAppError(mine)) return mine;
  const snaps = new Map((mine?.snapshots ?? []).map((s) => [s.instant, s]));
  const future = new Set(mine?.future ?? []);
  const warnings = [...(mine?.warnings ?? [])];
  const missing: string[] = [];
  for (const [instant, answer] of shared) {
    const snap = isAppError(answer) ? undefined : answer.snapshots.find((s) => s.instant === instant);
    if (snap) snaps.set(instant, narrowSnapshot(snap, iteration));
    else if (!isAppError(answer) && answer.future.includes(instant)) future.add(instant);
    else missing.push(instant);
    if (!isAppError(answer)) for (const w of answer.warnings) if (!warnings.includes(w)) warnings.push(w);
  }
  if (missing.length > 0) {
    const more = await load({ instants: missing, iteration });
    if (isAppError(more)) return more;
    for (const s of more.snapshots) snaps.set(s.instant, s);
    for (const f of more.future) future.add(f);
    for (const w of more.warnings) if (!warnings.includes(w)) warnings.push(w);
  }
  const seen = new Set<string>();
  const order = request.instants.filter((i) => !seen.has(i) && seen.add(i));
  return {
    snapshots: order.flatMap((i) => snaps.get(i) ?? []),
    future: order.filter((i) => future.has(i) && !snaps.has(i)),
    warnings,
  };
}
