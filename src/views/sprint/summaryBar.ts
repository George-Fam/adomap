import type { Amount, Bucket, Summary } from '../../domain/sprintReview';
import { h } from '../shared/dom';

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

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** "8 pts, 3 items" with points, "3 items" without. */
function amountText(e: BucketEntry, usePoints: boolean, noun: (n: number) => string): string {
  const n = `${e.count} ${noun(e.count)}`;
  return usePoints ? `${fmt(e.value)} pts, ${n}` : n;
}

/**
 * The Sprint summary bar: "<n> pts committed · <m> items" (`noun` names the items: the level the
 * summary counts, when not the cards), a segmented bar of the committed work
 * by status, and a legend with labelled values. Every colour has its text: the legend and chips
 * name each bucket, and the bar has a text label with the same figures.
 */
export function renderSummaryBar(
  s: Summary,
  usePoints: boolean,
  noun: (n: number) => string = (n) => (n === 1 ? 'item' : 'items'),
): HTMLElement {
  const m = summaryBarModel(s, usePoints);
  const unit = usePoints ? 'pts' : noun(m.total);
  const count = (n: number): string => `${n} ${noun(n)}`;
  const wrap = h('section', { class: 'sprint-sum', 'aria-label': 'Sprint summary' });

  const head = h('div', { class: 'sprint-sum-head' });
  head.append(
    h('span', { class: 'sprint-sum-total' }, fmt(m.total)),
    h('span', { class: 'sprint-sum-unit' }, `${unit} committed`),
  );
  if (usePoints) head.append(h('span', { class: 'sprint-sum-sub' }, `· ${count(m.items)}`));
  if (m.chips.length > 0) {
    const chips = h('span', { class: 'sprint-sum-chips' });
    for (const c of m.chips) {
      chips.append(
        h(
          'span',
          { class: 'chip sprint-sum-chip', 'data-bucket': c.bucket },
          h('i', { class: 'sprint-sum-sq', 'aria-hidden': 'true' }),
          `${c.label} `,
          h('b', {}, usePoints ? `${fmt(c.value)} pts` : fmt(c.count)),
          usePoints ? ` (${count(c.count)})` : '',
        ),
      );
    }
    head.append(chips);
  }

  const bar = h('div', { class: 'sprint-bar sprint-sum-bar', role: 'img' });
  bar.setAttribute(
    'aria-label',
    m.total > 0
      ? `Committed by status: ${m.segments.map((g) => `${g.label} ${amountText(g, usePoints, noun)}`).join('; ')}`
      : 'Nothing committed',
  );
  for (const g of m.segments) {
    const seg = h('span', { class: `sprint-seg sprint-seg-${g.bucket}` });
    seg.style.setProperty('--w', `${g.percent}%`);
    seg.title = `${g.label}: ${amountText(g, usePoints, noun)}`;
    bar.append(seg);
  }

  const legend = h('ul', { class: 'sprint-sum-legend', 'aria-label': 'By status' });
  for (const e of m.legend) {
    const li = h(
      'li',
      {
        class: `sprint-sum-key${e.zero ? ' zero' : ''}`,
        'data-bucket': e.bucket,
        title: amountText(e, usePoints, noun),
      },
      h('i', { class: 'sprint-sum-sq', 'aria-hidden': 'true' }),
      h('b', {}, fmt(e.value)),
      ` ${e.label.toLowerCase()}`,
      usePoints && h('span', { class: 'sprint-sum-n' }, `(${count(e.count)})`),
    );
    legend.append(li);
  }

  wrap.append(head, bar, legend);
  return wrap;
}
