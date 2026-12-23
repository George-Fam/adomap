import type { MapColumn } from '../mapModel';
import { DAY, columnEnd, columnStart, currentIndex, time } from '../sprints';

// Seeded mulberry32 PRNG so charts and tests get deterministic draws.
export function prng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Infinity;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1] ?? Infinity;
}

export interface SimulationOptions {
  runs?: number;
  seed?: number;
  maxSprints?: number;
  firstFraction?: number;
  // Off when only the finish dates are read: the bands and shares of a chart are most of the time taken.
  bands?: boolean;
}

export interface Band {
  low: number;
  mid: number;
  high: number;
}

export interface Simulation {
  runs: number;
  sample: number;
  done50: number | null;
  done85: number | null;
  bands: Band[];
  doneBy: number[];
}

export function simulate(
  remaining: number,
  velocities: readonly number[],
  o: SimulationOptions = {},
): Simulation | null {
  const r = runs(remaining, velocities, o);
  return r && summarizeRuns(r, o.bands);
}

export interface Runs {
  paths: number[][];
  finish: number[];
  sample: number;
  max: number;
}

export function runs(remaining: number, velocities: readonly number[], o: SimulationOptions = {}): Runs | null {
  const count = o.runs ?? 2000;
  const max = o.maxSprints ?? 100;
  const first = Math.min(1, Math.max(0, o.firstFraction ?? 1));
  if (velocities.length === 0 || !velocities.some((v) => v > 0)) return null;
  const rand = prng(o.seed ?? 1);
  const paths: number[][] = [];
  const finish: number[] = [];
  for (let r = 0; r < count; r += 1) {
    let left = Math.max(0, remaining);
    const path = [left];
    let k = 0;
    while (left > 0 && k < max) {
      const v = velocities[Math.floor(rand() * velocities.length)] ?? 0;
      left = Math.max(0, left - (k === 0 ? v * first : v));
      k += 1;
      path.push(left);
    }
    paths.push(path);
    finish.push(left > 0 ? Infinity : k);
  }
  return { paths, finish, sample: velocities.length, max };
}

export function summarizeRuns({ paths, finish: unsorted, sample, max }: Runs, withBands = true): Simulation {
  const count = paths.length;
  const finish = [...unsorted].sort((a, b) => a - b);
  const at = (p: number): number | null => {
    const v = percentile(finish, p);
    return Number.isFinite(v) ? v : null;
  };
  const done50 = at(0.5);
  const done85 = at(0.85);
  const bands: Band[] = [];
  const doneBy: number[] = [];
  for (let k = 0; withBands && k <= (done85 ?? max); k += 1) {
    const col = paths.map((p) => (k < p.length ? (p[k] ?? 0) : 0)).sort((a, b) => a - b);
    bands.push({ low: percentile(col, 0.15), mid: percentile(col, 0.5), high: percentile(col, 0.85) });
    doneBy.push(finish.filter((f) => f <= k).length / count);
  }
  return { runs: count, sample, done50, done85, bands, doneBy };
}

export interface TeamRuns {
  runs: Runs;
  ends: readonly number[];
}

export interface Combined {
  steps: number[];
  sim: Simulation;
}

// Truncate steps to the earliest team horizon so every team's runs remain defined; all teams must share the same run count.
export function combine(teams: readonly TeamRuns[], withBands = true): Combined | null {
  const first = teams[0];
  if (!first) return null;
  const count = first.runs.paths.length;
  const horizon = Math.min(...teams.map((t) => t.ends[t.runs.max - 1] ?? t.ends.at(-1) ?? Infinity));
  const steps = [...new Set(teams.flatMap((t) => t.ends.filter((e) => e <= horizon)))].sort((a, b) => a - b);
  const doneAt = (t: TeamRuns, at: number): number => t.ends.filter((e) => e <= at).length;
  const finishAt = (t: TeamRuns, r: number): number => {
    const k = t.runs.finish[r] ?? Infinity;
    if (!Number.isFinite(k)) return Infinity;
    return k === 0 ? -Infinity : (t.ends[k - 1] ?? Infinity);
  };
  const projectFinish = Array.from({ length: count }, (_, r) => Math.max(...teams.map((t) => finishAt(t, r))));
  const need = (p: number): number => Math.min(count, Math.max(1, Math.ceil(p * count)));
  const doneShare = (at: number): number => projectFinish.filter((f) => f <= at).length / count;
  const stepWhere = (p: number): number | null => {
    const i = steps.findIndex((s) => projectFinish.filter((f) => f <= s).length >= need(p));
    return i < 0 ? null : i + 1;
  };
  const done50 = stepWhere(0.5);
  const done85 = stepWhere(0.85);
  const last = done85 ?? steps.length;
  const bands: Band[] = [];
  const doneBy: number[] = [];
  for (let k = 0; withBands && k <= last; k += 1) {
    const at = k === 0 ? -Infinity : (steps[k - 1] ?? Infinity);
    const totals = Array.from({ length: count }, (_, r) =>
      teams.reduce((sum, t) => {
        const path = t.runs.paths[r] ?? [];
        const j = k === 0 ? 0 : doneAt(t, at);
        return sum + (j < path.length ? (path[j] ?? 0) : 0);
      }, 0),
    ).sort((a, b) => a - b);
    bands.push({ low: percentile(totals, 0.15), mid: percentile(totals, 0.5), high: percentile(totals, 0.85) });
    doneBy.push(k === 0 ? projectFinish.filter((f) => f === -Infinity).length / count : doneShare(at));
  }
  return {
    steps,
    sim: { runs: count, sample: Math.max(...teams.map((t) => t.runs.sample)), done50, done85, bands, doneBy },
  };
}

export interface FutureSprint {
  name: string;
  end: number;
  extrapolated: boolean;
}

export interface FutureSprints {
  sprints: FutureSprint[];
  firstFraction: number;
  lengthDays: number;
}

function nextName(last: string, k: number): string {
  const m = /^(.*?)(\d+)$/.exec(last);
  return m ? `${m[1] ?? ''}${Number(m[2]) + k}` : `${last} +${k}`;
}

export function futureSprints(columns: readonly MapColumn[], asOf: string, count: number): FutureSprints {
  const now = time(asOf) ?? 0;
  const dated = columns
    .map((c) => ({ name: c.name, start: columnStart(c), end: columnEnd(c), path: c.path }))
    .filter((c): c is { name: string; start: number; end: number; path: string } => {
      return c.path !== null && c.start !== null && c.end !== null && c.end > c.start;
    })
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const starts = dated.map((c) => c.start);
  const steps = starts
    .slice(1)
    .map((s, i) => Math.round((s - (starts[i] ?? s)) / DAY))
    .filter((d) => d > 0);
  steps.sort((a, b) => a - b);
  const own = dated[0] ? Math.round((dated[0].end - dated[0].start) / DAY) : 0;
  const lengthDays = steps.length > 0 ? (steps[Math.floor((steps.length - 1) / 2)] ?? 14) : own > 0 ? own : 14;

  const cur = columns[currentIndex(columns, asOf)];
  const runningDated = cur ? dated.find((c) => c.path === cur.path) : undefined;
  // A second running sprint is still to come, as in Azure DevOps.
  const later = runningDated ? dated.slice(dated.indexOf(runningDated) + 1) : dated.filter((c) => c.start > now);
  const ahead = later.filter((c) => c.end > now);
  const sprints: FutureSprint[] = [];
  if (runningDated) sprints.push({ name: runningDated.name, end: runningDated.end, extrapolated: false });
  for (const c of ahead) {
    if (sprints.length >= count) break;
    sprints.push({ name: c.name, end: c.end, extrapolated: false });
  }
  const last = sprints.at(-1) ?? dated.at(-1);
  let end = Math.max(last?.end ?? now, now);
  const base = last?.name ?? 'Sprint 0';
  let k = 0;
  while (sprints.length < count) {
    k += 1;
    end = new Date(end).setDate(new Date(end).getDate() + lengthDays);
    sprints.push({ name: nextName(base, k), end, extrapolated: true });
  }
  const firstFraction = runningDated
    ? Math.min(1, Math.max(0, (runningDated.end - now) / (runningDated.end - runningDated.start)))
    : 1;
  return { sprints: sprints.slice(0, count), firstFraction, lengthDays };
}
