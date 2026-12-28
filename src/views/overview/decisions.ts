import { activeSnoozes, type Snoozes } from '../attention/snooze';
import { DEFAULT_STALE_DAYS } from '../attention/model';
import { atThreshold, buildAttention, type AttentionContext, type Row } from '../attention/rank';
import { notChecked } from '../attention/text';

const TOP = 5;
const REASONS = 2;

export interface Decisions {
  rows: Row[];
  total: number;
  snoozed: number;
  notChecked: string | null;
}

// The Attention list itself, so both views always agree on what is first and on the total.
export function decisions(ctx: AttentionContext, snoozes: Snoozes, now: string): Decisions {
  const attention = buildAttention(ctx, undefined, ctx.asOf);
  const asleep = activeSnoozes(snoozes, ctx.byId, now);
  const found = atThreshold(attention.rows, DEFAULT_STALE_DAYS);
  const awake = found.filter((r) => !asleep.has(r.item.id));
  return {
    rows: awake.slice(0, TOP),
    total: awake.length,
    snoozed: found.length - awake.length,
    notChecked: attention.off.length > 0 ? notChecked(attention.off) : null,
  };
}

// `full` writes out the dates that the page shows only on hover, for paper.
export function whyText(row: Row, full = false): string {
  const n = row.waiting.length;
  const waiting = n > 0 ? [n === 1 ? '1 item waits on it' : `${n} items wait on it`] : [];
  return [...waiting, ...row.reasons.slice(0, REASONS).map((r) => (full && r.full) || r.text)].join(' · ');
}
