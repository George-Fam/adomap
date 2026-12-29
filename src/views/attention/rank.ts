import type { WorkItem } from '../../api/generated/WorkItem';
import { dueCheck, inAttention, linkJudge, type Late, type Risk } from '../../domain/due';
import { waitingOnIt } from '../../domain/linkItems';
import { childrenIndex, daysSince, isInProgress } from '../../domain/workspace';
import { heldUp, type HeldUp, type HeldUpContext } from '../blockers/model';
import type { ViewContext } from '../contract';
import type { MapColumn } from '../../domain/mapModel';
import { attentionInput, runRules, undatedItems, type RuleKey } from './model';
import { heldReason, reasonText, riskReason } from './text';

export const THRESHOLDS = [7, 14, 30] as const;

export type ReasonKey = Exclude<RuleKey, 'carryOver' | 'lateTarget'> | 'leftIn' | 'risk' | 'blocked' | 'dependency';

export interface Reason {
  key: ReasonKey;
  text: string;
  // The sentence with the dates, when `text` leaves them out.
  full?: string;
  amount: number;
}

export interface Row {
  item: WorkItem;
  waiting: number[];
  late: Late | null;
  unchanged: number | null;
  reasons: Reason[];
}

export interface Attention {
  rows: Row[];
  next: Row[];
  nearlyDone: Row[];
  undated: number;
  held: HeldUp;
  kids: Map<number, WorkItem[]>;
  sprints: ReadonlyMap<string, MapColumn>;
  rowOf: (item: WorkItem) => Row;
  off: Array<{ key: RuleKey; title: string; needs: string }>;
}

export type AttentionContext = HeldUpContext & Pick<ViewContext, 'ready' | 'linkItems' | 'units'>;

const REASON_ORDER: readonly ReasonKey[] = [
  'blocked',
  'dependency',
  'late',
  'risk',
  'stale',
  'leftIn',
  'blockedNoReason',
  'notStarted',
  'doneLate',
  'noOwner',
  'noEstimate',
  'orphan',
  'mismatch',
  'next',
  'nearlyDone',
];

// The main reason on the page is the first of these the row has: what stops the work, what holds up others, then the two
// numbers the list is ranked by. The other reasons follow in the order above, which MCP answers keep.
export const URGENT: readonly ReasonKey[] = ['blocked', 'risk', 'late', 'stale'];
const PAGE_ORDER = [...URGENT, ...REASON_ORDER.filter((k) => !URGENT.includes(k))];

// Sorts rows by main reason, the most urgent first, and the largest number first within one.
export function urgency({ reasons: [main] }: Row): number | null {
  return main ? PAGE_ORDER.indexOf(main.key) * 1e6 - main.amount : null;
}

function byImportance(a: Row, b: Row): number {
  return (
    b.waiting.length - a.waiting.length ||
    (b.late?.days ?? 0) - (a.late?.days ?? 0) ||
    (b.unchanged ?? 0) - (a.unchanged ?? 0) ||
    a.item.id - b.item.id
  );
}

// One risk per row, the one with the most days: for one item that is the link that needs it first.
function risksByRow(ctx: AttentionContext): Map<number, Risk> {
  const judge = linkJudge(ctx);
  const out = new Map<number, Risk>();
  for (const { pred, succ, row } of ctx.openItemLinks.exact) {
    const d = judge(pred, succ);
    if (d && inAttention(d) && d.days > (out.get(row)?.days ?? 0)) out.set(row, d);
  }
  return out;
}

// `shownAt` is for the page and the report: the main reason comes first and a dependency risk is written short.
export function buildAttention(ctx: AttentionContext, staleDays: number = THRESHOLDS[0], shownAt?: string): Attention {
  const input = attentionInput(ctx, staleDays);
  const rowOf = (item: WorkItem): Row => ({
    item,
    waiting: waitingOnIt(item.id, ctx.openItemLinks),
    late: null,
    // In-progress items only, matching the Stale check so sorting never uses a hidden value.
    unchanged: isInProgress(item) ? daysSince(item.changed, ctx.asOf) : null,
    reasons: [],
  });
  const rows = new Map<number, Row>();
  const rowFor = (item: WorkItem): Row => {
    const row = rows.get(item.id) ?? rowOf(item);
    rows.set(item.id, row);
    return row;
  };
  // Informational filters, not problems: kept out of rows so they do not enter All or its count.
  const apart = { next: [] as Row[], nearlyDone: [] as Row[] };
  const off: Attention['off'] = [];
  for (const r of runRules(input)) {
    // Replaced by dueCheck's late and leftIn reasons below.
    if (r.key === 'carryOver' || r.key === 'lateTarget') continue;
    if (r.off !== null) off.push({ key: r.key, title: r.title, needs: r.off });
    for (const hit of r.hits) {
      const item = ctx.byId.get(hit.id);
      if (!item) continue;
      const own = r.key === 'next' || r.key === 'nearlyDone' ? apart[r.key] : null;
      const row = own ? rowOf(item) : rowFor(item);
      own?.push(row);
      row.reasons.push({ key: r.key, text: reasonText(r.key, hit.detail), amount: hit.amount ?? 0 });
    }
  }
  for (const item of input.items) {
    const due = dueCheck(item, input.sprints, ctx.asOf);
    if (due.late) rowFor(item).late = due.late;
    if (due.leftIn !== null && !due.late?.sprint)
      rowFor(item).reasons.push({ key: 'leftIn', text: reasonText('leftIn', due.leftIn), amount: 0 });
  }
  for (const [id, d] of risksByRow(ctx)) {
    const item = ctx.byId.get(id);
    if (item && ctx.isOwn(item))
      rowFor(item).reasons.push({ key: 'risk', ...riskReason(d, id, shownAt), amount: d.days });
  }
  const held = heldUp(ctx);
  for (const r of held.blocked)
    rowFor(r.item).reasons.push({ key: 'blocked', text: heldReason('blocked', r), amount: r.age ?? 0 });
  for (const r of held.open)
    rowFor(r.item).reasons.push({ key: 'dependency', text: heldReason('dependency', r), amount: r.age ?? 0 });
  const order = shownAt === undefined ? REASON_ORDER : PAGE_ORDER;
  const at = (r: Reason): number => order.indexOf(r.key);
  for (const row of rows.values()) row.reasons.sort((a, b) => at(a) - at(b));
  return {
    rows: [...rows.values()].sort(byImportance),
    ...apart,
    undated: undatedItems(input).length,
    held,
    kids: childrenIndex(input.loaded),
    sprints: input.sprints,
    rowOf,
    off,
  };
}

// Rows are built once at the lowest threshold; a higher one only takes reasons away.
export function atThreshold(rows: readonly Row[], staleDays: number): Row[] {
  const keep = (r: Reason): boolean => r.key !== 'stale' || r.amount >= staleDays;
  return rows.flatMap((row) => {
    if (row.reasons.every(keep)) return [row];
    const reasons = row.reasons.filter(keep);
    return reasons.length > 0 ? [{ ...row, reasons }] : [];
  });
}

export function filterRows(rows: readonly Row[], key: ReasonKey): Row[] {
  const amount = (row: Row): number => row.reasons.find((r) => r.key === key)?.amount ?? 0;
  return rows.filter((row) => row.reasons.some((r) => r.key === key)).sort((a, b) => amount(b) - amount(a));
}
