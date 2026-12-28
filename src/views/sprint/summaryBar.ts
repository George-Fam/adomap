import { countedLevelText } from '../../domain/pace/points';
import { unitWhy } from '../../domain/pace/teamUnit';
import type { ViewContext } from '../contract';
import type { Amount, Bucket, Summary } from '../../domain/sprintReview';

export const summaryWhy = ({ units, profile }: Pick<ViewContext, 'units' | 'profile'>, level: number): string =>
  [...(units ? [unitWhy(units).replace(/\.$/, '')] : []), countedLevelText(profile, level)].join('. ');

export const BUCKET_LABEL: Record<Bucket, string> = {
  done: 'Done',
  late: 'Done late',
  inProgress: 'In progress',
  blocked: 'Blocked or waiting',
  notStarted: 'Not started',
  removed: 'Removed',
};

// Committed buckets in display order; removed items are not committed.
export const BAR_BUCKETS: readonly Bucket[] = ['done', 'late', 'inProgress', 'blocked', 'notStarted'];
const LEGEND_BUCKETS: readonly Bucket[] = ['done', 'inProgress', 'blocked', 'notStarted'];
const CHIP_BUCKETS: readonly Bucket[] = ['late', 'removed'];

export interface BucketEntry {
  bucket: Bucket;
  label: string;
  value: number;
  count: number;
}

export interface Segment extends BucketEntry {
  percent: number;
}

export interface SummaryBarModel {
  total: number;
  items: number;
  segments: Segment[];
  legend: Array<BucketEntry & { zero: boolean }>;
  chips: BucketEntry[];
}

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
