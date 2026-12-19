/**
 * The forecast of the full burndown (#98), pure: a Monte Carlo simulation over past sprint
 * velocities, and the future sprints it lands in. No DOM; unit-tested in `monteCarlo.test.ts`.
 */
import type { MapColumn } from '../../../domain/mapModel';
import { columnEnd, columnStart, currentIndex, time } from '../../../domain/sprints';

const DAY = 86_400_000;

/** A small seeded PRNG (mulberry32): the same seed gives the same draws, so charts and tests are stable. */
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

/** Nearest-rank percentile `p` (0..1) of ascending `sorted`; `Infinity` beyond the end. */
function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Infinity;
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil(p * sorted.length)));
  return sorted[rank - 1] ?? Infinity;
}

export interface SimulationOptions {
  /** Default 2000. */
  runs?: number;
  /** Default 1. */
  seed?: number;
  /** A run that has not reached 0 after this many sprints stops there. Default 100. */
  maxSprints?: number;
  /** Share (0..1] of the first forecast sprint still to run (the running sprint); its draw is scaled by it. Default 1. */
  firstFraction?: number;
}

/** Remaining points after k forecast sprints, over the runs: 15th, 50th and 85th percentiles. */
export interface Band {
  low: number;
  mid: number;
  high: number;
}

export interface Simulation {
  runs: number;
  /** How many sprints the velocities were drawn from. */
  sample: number;
  /** The smallest number of forecast sprints after which at least 50% of runs reached 0; null beyond `maxSprints`. */
  done50: number | null;
  /** Same, for 85% of runs. */
  done85: number | null;
  /** `bands[k]`: remaining after k forecast sprints, k = 0 (now) up to `done85` (or `maxSprints`). */
  bands: Band[];
  /** `doneBy[k]`: share (0..1) of runs that reached 0 after k forecast sprints, same length as `bands`. */
  doneBy: number[];
}

/**
 * Draws random past velocities (uniformly, with replacement) until `remaining` reaches 0, `runs`
 * times. Null when there is nothing to draw from or no velocity is above 0 (it would never end).
 */
export function simulate(
  remaining: number,
  velocities: readonly number[],
  o: SimulationOptions = {},
): Simulation | null {
  const runs = o.runs ?? 2000;
  const max = o.maxSprints ?? 100;
  const first = Math.min(1, Math.max(0, o.firstFraction ?? 1));
  if (velocities.length === 0 || !velocities.some((v) => v > 0)) return null;
  const rand = prng(o.seed ?? 1);
  const paths: number[][] = [];
  const finish: number[] = [];
  for (let r = 0; r < runs; r += 1) {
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
  finish.sort((a, b) => a - b);
  const at = (p: number): number | null => {
    const v = percentile(finish, p);
    return Number.isFinite(v) ? v : null;
  };
  const done50 = at(0.5);
  const done85 = at(0.85);
  const bands: Band[] = [];
  const doneBy: number[] = [];
  for (let k = 0; k <= (done85 ?? max); k += 1) {
    const col = paths.map((p) => (k < p.length ? (p[k] ?? 0) : 0)).sort((a, b) => a - b);
    bands.push({ low: percentile(col, 0.15), mid: percentile(col, 0.5), high: percentile(col, 0.85) });
    doneBy.push(finish.filter((f) => f <= k).length / runs);
  }
  return { runs, sample: velocities.length, done50, done85, bands, doneBy };
}

/** A sprint the forecast counts in. */
export interface FutureSprint {
  name: string;
  /** First instant after the sprint (ms), as `columnEnd`. */
  end: number;
  /** Dates from the sprint length, not from an iteration. */
  extrapolated: boolean;
}

export interface FutureSprints {
  sprints: FutureSprint[];
  /** Share of the first sprint still to run at `asOf` (the running sprint); 1 when none is running. */
  firstFraction: number;
  /** The sprint length extrapolated dates use, in days. */
  lengthDays: number;
}

/** The next name in a series ending in a number (`Sprint 8` -> `Sprint 9`), else `<name> +k`. */
function nextName(last: string, k: number): string {
  const m = /^(.*?)(\d+)$/.exec(last);
  return m ? `${m[1] ?? ''}${Number(m[2]) + k}` : `${last} +${k}`;
}

/**
 * The first `count` sprints the forecast counts in: the running sprint (if any), then the dated
 * iterations after it, then sprints of the usual length (the median from one sprint start to the
 * next, else one sprint's own length, else 14 days) named after the last one.
 */
export function futureSprints(columns: readonly MapColumn[], asOf: string, count: number): FutureSprints {
  const now = time(asOf) ?? 0;
  const dated = columns
    .map((c) => ({ name: c.name, start: columnStart(c), end: columnEnd(c), path: c.path }))
    .filter((c): c is { name: string; start: number; end: number; path: string } => {
      return c.path !== null && c.start !== null && c.end !== null && c.end > c.start;
    })
    .sort((a, b) => a.start - b.start);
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
  const ahead = dated.filter((c) => c.start > now);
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
