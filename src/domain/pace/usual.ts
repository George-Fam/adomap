/**
 * The usual sprint behind the sprint burndown (Pace panel, #100): the burndowns of the last finished
 * sprints, each scaled to the share of the sprint elapsed (x) and of the points at its start (y), as
 * a band (median and range) on the selected sprint's axis, and how the selected sprint compares. No DOM.
 */
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import type { Profile } from '../../api/generated/Profile';
import { sprintIndices } from '../sprintReview';
import { isFinished } from '../sprints';
import {
  burndownDays,
  burndownPlan,
  burndownSeries,
  burndownTotal,
  type BurndownPlan,
  type Counts,
  type BurndownPoint,
} from './burndown';
import { countsIn, type PaceInput } from './input';

/** How many finished sprints the usual sprint is made of, at most. */
export const USUAL_SPRINTS = 6;
/** Fewer finished sprints with history than this: no band, a note. */
export const USUAL_MIN = 2;

/** A finished sprint the usual sprint reads, and the history request of its burndown. */
export interface UsualSource {
  /** An index into the columns. */
  index: number;
  name: string;
  plan: Exclude<BurndownPlan, { note: string }>;
}

/**
 * The last `USUAL_SPRINTS` sprints finished before the selected one (at the view's as-of time) whose
 * burndown can be drawn (dates, not too long), in column order. Each one's request is the one its own
 * burndown sends (one per sprint, within the history request's instant limit), so the answers are
 * shared with it and, being all in the past, cached.
 */
export function usualPlan(input: PaceInput): UsualSource[] {
  if (!input.usePoints) return [];
  const out: UsualSource[] = [];
  for (const i of sprintIndices(input.model.columns)) {
    const col = input.model.columns[i];
    if (!col || i >= input.sprint || !isFinished(col, input.asOf)) continue;
    const plan = burndownPlan({ ...input, sprint: i });
    if ('note' in plan) continue;
    out.push({ index: i, name: col.name, plan });
  }
  return out.slice(-USUAL_SPRINTS);
}

/**
 * The open points at the start of a sprint (its first boundary), whatever the days mode: the base
 * of every "% left", so that "All days" and "Working days only" give one verdict. 0 without a snapshot.
 */
export function sprintStart(
  plan: { bounds: readonly Date[]; nowMs: number; nowInstant: string },
  snaps: readonly HistorySnapshot[],
  profile: Profile,
  counts: Counts,
): number {
  const all = { working: plan.bounds.map(() => true), only: false };
  const first = burndownSeries(plan, snaps, profile, counts, all)[0];
  return first ? burndownTotal(first) : 0;
}

/** One finished sprint's burndown in shares: `f` of the sprint elapsed, `share` of its start points left. */
export interface UsualCurve {
  index: number;
  name: string;
  /** Open points at its start. */
  start: number;
  points: { f: number; share: number }[];
}

/**
 * A finished sprint's burndown points as shares of the points at its start (`start`, default the
 * first point's), or null when it has no history to compare with: a point not reached (missing
 * snapshot) or no open points at its start.
 */
export function usualCurve(
  source: { index: number; name: string },
  points: readonly BurndownPoint[],
  start: number | null = null,
): UsualCurve | null {
  const first = points[0];
  const last = points.length - 1;
  if (!first || last < 1 || points.some((p) => p.remaining === null)) return null;
  start ??= burndownTotal(first);
  if (start <= 0) return null;
  return {
    index: source.index,
    name: source.name,
    start,
    points: points.map((p) => ({ f: p.x / last, share: burndownTotal(p) / start })),
  };
}

/** The share a curve has left at `f` (0 to 1) of its sprint: linear between its points. */
export function shareAt(curve: Pick<UsualCurve, 'points'>, f: number): number {
  const pts = curve.points;
  const first = pts[0];
  if (!first) return 1;
  if (f <= first.f) return first.share;
  for (let k = 1; k < pts.length; k++) {
    const a = pts[k - 1] as { f: number; share: number };
    const b = pts[k] as { f: number; share: number };
    if (f <= b.f) return b.f === a.f ? b.share : a.share + ((f - a.f) / (b.f - a.f)) * (b.share - a.share);
  }
  return (pts.at(-1) as { share: number }).share;
}

/** The median of `values` (the mean of the two middle ones for an even count); 0 for none. */
export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

/** The usual sprint at a share `f` of the sprint elapsed: the median and the range of the curves' shares left. */
export interface UsualBandPoint {
  f: number;
  median: number;
  low: number;
  high: number;
}

/**
 * The band at each of `fractions`: median and range (min to max). With at most six sprints, the
 * quartiles would be the second lowest and second highest at best (nearest rank), barely narrower
 * than the range and harder to read, so the band is the whole range of the sprints shown.
 */
export function usualBand(curves: readonly UsualCurve[], fractions: readonly number[]): UsualBandPoint[] {
  return fractions.map((f) => {
    const v = curves.map((c) => shareAt(c, f));
    return { f, median: median(v), low: Math.min(...v), high: Math.max(...v) };
  });
}

export type UsualPace = 'behind' | 'ahead' | 'on';

/** How the selected sprint compares with the usual sprint at its last reached point. */
export interface UsualStatus {
  pace: UsualPace;
  /** The point compared (its `x`): the day on the axis (a working day with "working days only"). */
  day: number;
  /** The usual (median) share left there, and the selected sprint's. */
  usual: number;
  now: number;
  /** The status line in two parts: its verdict ("Behind our usual pace") and the rest, after a space. */
  label: string;
  rest: string;
}

const pct = (share: number): string => `${Math.round(share * 100)}%`;

/**
 * How far from the usual (median) share left the selected sprint may be and still be on the usual
 * pace, in shares of the points at its start: 10 percentage points. The median of at most six sprints
 * moves by about that much from one sprint more or less, and in a sprint of 20 to 40 points it is one
 * or two cards (3 to 5 points), the step a burndown moves by when a card is done; a smaller tolerance
 * would call a sprint one card late behind, a larger one would hide a sprint a third of a sprint late.
 * The band (min to max) is not the rule: it reaches 0% left at the end as soon as one sprint finished
 * everything, so any finished sprint would read "on our usual pace".
 */
export const USUAL_TOLERANCE = 0.1;

/**
 * The status line at the selected sprint's last reached point after its start, or null before the
 * end of its first day or without open points at its start. Behind when its share left is more than
 * `USUAL_TOLERANCE` above the usual (median) share, ahead when more than that below it, on the usual
 * pace otherwise.
 */
export function usualStatus(
  points: readonly BurndownPoint[],
  band: readonly UsualBandPoint[],
  only: boolean,
  start: number | null = null,
): UsualStatus | null {
  const first = points[0];
  start ??= first ? burndownTotal(first) : 0;
  if (!first || first.remaining === null || start <= 0) return null;
  const at = points.filter((p) => p.remaining !== null && p.x > 0).at(-1);
  const b = at ? band[at.x] : undefined;
  if (!at || !b) return null;
  const now = burndownTotal(at) / start;
  // Compared in the whole percents the line shows, so "usual: 50%, now: 60%" always reads "on".
  const gap = Math.round(now * 100) - Math.round(b.median * 100);
  const tolerance = Math.round(USUAL_TOLERANCE * 100);
  const pace: UsualPace = gap > tolerance ? 'behind' : gap < -tolerance ? 'ahead' : 'on';
  const end = at.x === points.length - 1 && !at.sofar;
  const when = end ? 'at the end' : `on ${only ? 'working ' : ''}day ${at.x}${at.sofar ? ' so far' : ''}`;
  const label = `${pace === 'behind' ? 'Behind' : pace === 'ahead' ? 'Ahead of' : 'On'} our usual pace`;
  const rest = `${when} (usual: ${pct(b.median)} left, ${end ? 'this sprint' : 'now'}: ${pct(now)})`;
  return { pace, day: at.x, usual: b.median, now, label, rest };
}

/** The status line as one sentence. */
export function usualSentence(s: UsualStatus): string {
  return `${s.label} ${s.rest}.`;
}

export type Usual =
  | { note: string }
  | {
      curves: UsualCurve[];
      /** One per point of the selected sprint's burndown (`band[p.x]`). */
      band: UsualBandPoint[];
      status: UsualStatus | null;
      /** The selected sprint's open points at its start: what the shares are of. */
      start: number;
    };

/**
 * The usual sprint for the selected sprint's `points` (drawn with `only`: working days only), from
 * each source's history answer (null: it failed). `start` is the selected sprint's open points at
 * its start (`sprintStart`), the base of its share left in either days mode, as each finished
 * sprint's own start is of its curve. The finished sprints are read in the same days
 * mode: with "working days only", the share elapsed is over working days.
 */
export function usualFrom(
  input: PaceInput,
  sources: readonly UsualSource[],
  answers: readonly (readonly HistorySnapshot[] | null)[],
  points: readonly BurndownPoint[],
  only: boolean,
  start: number,
): Usual {
  const curves: UsualCurve[] = [];
  sources.forEach((src, k) => {
    const snaps = answers[k];
    if (!snaps) return;
    const days = burndownDays(input.calendar, src.plan.bounds, only);
    const counts = countsIn(input);
    const series = burndownSeries(src.plan, snaps, input.profile, counts, days);
    const curve = usualCurve(src, series, sprintStart(src.plan, snaps, input.profile, counts));
    if (curve) curves.push(curve);
  });
  if (curves.length < USUAL_MIN) {
    const n = curves.length;
    return {
      note: `No usual sprint: it needs ${USUAL_MIN} finished sprints with history; there ${n === 1 ? 'is 1' : `are ${n === 0 ? 'none' : n}`}.`,
    };
  }
  const last = Math.max(1, points.length - 1);
  const band = usualBand(
    curves,
    points.map((p) => p.x / last),
  );
  return { curves, band, status: usualStatus(points, band, only, start), start };
}
