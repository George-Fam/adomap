import type { Amount, Bucket, Summary } from '../../domain/sprintReview';

/** Bucket names as the Sprint view shows them. */
export const BUCKET_LABEL: Record<Bucket, string> = {
  done: 'Done',
  late: 'Done late',
  inProgress: 'In progress',
  blocked: 'Blocked',
  notStarted: 'Not started',
  removed: 'Removed',
};

/** Buckets drawn in the bar, in order: the committed work (removed items are not committed). */
export const BAR_BUCKETS: readonly Bucket[] = ['done', 'late', 'inProgress', 'blocked', 'notStarted'];
/** Buckets in the legend, always shown (a zero is dimmed). */
const LEGEND_BUCKETS: readonly Bucket[] = ['done', 'inProgress', 'blocked', 'notStarted'];
/** Buckets shown as chips, only when they hold something. */
const CHIP_BUCKETS: readonly Bucket[] = ['late', 'removed'];

export interface BucketEntry {
  bucket: Bucket;
  label: string;
  /** Points, or items when the profile has no points field. */
  value: number;
  count: number;
}

export interface Segment extends BucketEntry {
  /** Share of the bar, 0 to 100. */
  percent: number;
}

export interface SummaryBarModel {
  /** Committed points (or items), and committed items. */
  total: number;
  items: number;
  segments: Segment[];
  legend: Array<BucketEntry & { zero: boolean }>;
  chips: BucketEntry[];
}

/**
 * What the Sprint summary bar shows for a sprint's summary: the committed total, one segment per
 * non-empty committed bucket (shares of the committed total), the legend (every bucket but Done
 * late and Removed, which are chips shown only when non-zero).
 */
export function summaryBarModel(s: Summary, usePoints: boolean): SummaryBarModel {
  const val = (a: Amount): number => (usePoints ? a.points : a.count);
  const entry = (b: Bucket): BucketEntry => ({
    bucket: b,
    label: BUCKET_LABEL[b],
    value: val(s[b]),
    count: s[b].count,
  });
  const total = BAR_BUCKETS.reduce((n, b) => n + val(s[b]), 0);
  const items = BAR_BUCKETS.reduce((n, b) => n + s[b].count, 0);
  const segments =
    total > 0
      ? BAR_BUCKETS.map(entry)
          .filter((e) => e.value > 0)
          .map((e) => ({ ...e, percent: (e.value / total) * 100 }))
      : [];
  const legend = LEGEND_BUCKETS.map(entry).map((e) => ({ ...e, zero: e.value === 0 && e.count === 0 }));
  const chips = CHIP_BUCKETS.map(entry).filter((e) => e.value > 0 || e.count > 0);
  return { total, items, segments, legend, chips };
}
