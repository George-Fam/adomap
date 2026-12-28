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
import type { BurndownUnit } from './unit';

export const USUAL_SPRINTS = 6;
export const USUAL_MIN = 2;

export interface UsualSource {
  index: number;
  name: string;
  plan: Exclude<BurndownPlan, { note: string }>;
}

// Reuse burndownPlan per sprint so history requests match and share cached burndown answers.
export function usualPlan(input: PaceInput, unit: BurndownUnit = 'points'): UsualSource[] {
  if (unit === 'points' && !input.usePoints) return [];
  const out: UsualSource[] = [];
  for (const i of sprintIndices(input.model.columns)) {
    const col = input.model.columns[i];
    if (!col || i >= input.sprint || !isFinished(col, input.asOf)) continue;
    const plan = burndownPlan({ ...input, sprint: i }, unit);
    if ('note' in plan) continue;
    out.push({ index: i, name: col.name, plan });
  }
  return out.slice(-USUAL_SPRINTS);
}

// Always use the sprint's first boundary as the "% left" base so all-days and working-days-only give one verdict.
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

export interface UsualCurve {
  index: number;
  name: string;
  start: number;
  points: { f: number; share: number }[];
}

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

export function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 === 1 ? (s[mid] as number) : ((s[mid - 1] as number) + (s[mid] as number)) / 2;
}

export interface UsualBandPoint {
  f: number;
  median: number;
  low: number;
  high: number;
}

// Use full min-max range rather than quartiles because with at most six sprints quartiles are nearly as wide and harder to read.
export function usualBand(curves: readonly UsualCurve[], fractions: readonly number[]): UsualBandPoint[] {
  return fractions.map((f) => {
    const v = curves.map((c) => shareAt(c, f));
    return { f, median: median(v), low: Math.min(...v), high: Math.max(...v) };
  });
}

export type UsualPace = 'behind' | 'ahead' | 'on';

export interface UsualStatus {
  pace: UsualPace;
  day: number;
  usual: number;
  now: number;
  // The sprint is over; `working` when the days counted are working days only.
  end: boolean;
  working: boolean;
  label: string;
  rest: string;
}

const pct = (share: number): string => `${Math.round(share * 100)}%`;

// 10 percentage points (~1-2 cards in a 20-40 pt sprint) matches median noise across <= 6 sprints;
// the min-max band is not used as the threshold because one completed sprint pulls its floor to 0%.
export const USUAL_TOLERANCE = 0.1;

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
  return { pace, day: at.x, usual: b.median, now, end, working: only, label, rest };
}

// The words of the pages. The images, the dashboard widget and the MCP tools keep `label` and `rest`.
export const USUAL_LABEL: Record<UsualPace, string> = {
  behind: 'Behind usual pace',
  on: 'Usual pace',
  ahead: 'Ahead of usual pace',
};

// What stands after USUAL_LABEL on a page. `sprints` is the number of sprints compared.
export function usualDetail(s: UsualStatus, unit: BurndownUnit, sprints: number): string {
  const when = s.end ? 'At sprint end' : `${s.working ? 'Working day' : 'Day'} ${s.day}`;
  const last = sprints === 1 ? 'the last sprint' : `the last ${sprints} sprints`;
  const left = `${pct(s.now)} of ${unit === 'points' ? 'points' : 'items'} left`;
  return `${when}: ${left} (usually ${pct(s.usual)} at this point in ${last})`;
}

export function usualSentence(s: UsualStatus): string {
  return `${s.label} ${s.rest}.`;
}

export type Usual =
  | { note: string }
  | {
      curves: UsualCurve[];
      band: UsualBandPoint[];
      status: UsualStatus | null;
      start: number;
    };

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
      note: `No usual pace: needs ${USUAL_MIN} finished sprints with history; there ${n === 1 ? 'is 1' : `are ${n === 0 ? 'none' : n}`}.`,
    };
  }
  const last = Math.max(1, points.length - 1);
  const band = usualBand(
    curves,
    points.map((p) => p.x / last),
  );
  return { curves, band, status: usualStatus(points, band, only, start), start };
}
