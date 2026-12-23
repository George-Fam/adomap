import { formatNumber } from '../../domain/pace/stats';
import type { WorkItem } from '../../api/generated/WorkItem';

export interface Fact {
  text: string;
  tone?: 'crit' | 'behind';
}

export type FactLine = readonly Fact[];

export interface FactRow {
  lead: string;
  id: number;
  title: string;
  note: string | null;
}

export interface FactList {
  heading: string;
  tone?: Fact['tone'];
  rows: readonly FactRow[];
}

export interface CardFacts {
  item: WorkItem;
  pct: number | null;
  lines: readonly FactLine[];
  conflicts?: FactList;
}

export function mainFacts({ item, pct }: Pick<CardFacts, 'item' | 'pct'>): string[] {
  const out = [item.assignee || 'Unassigned'];
  if (item.points !== null) out.push(`${formatNumber(item.points)} pt`);
  if (pct !== null) out.push(`${Math.round(pct * 100)}% done`);
  return out;
}

export function factLines(lines: ReadonlyArray<ReadonlyArray<Fact | null | false>>): FactLine[] {
  return lines.map((l) => l.filter((f): f is Fact => !!f)).filter((l) => l.length > 0);
}

export function sentence(line: ReadonlyArray<Fact | null | false>): Fact[] {
  const [first, ...rest] = line.filter((f): f is Fact => !!f);
  return first ? [{ ...first, text: first.text.charAt(0).toUpperCase() + first.text.slice(1) }, ...rest] : [];
}

// The aria-label screen readers hear: same facts and order as the tooltip.
export function plainFacts(f: CardFacts): string {
  const head = `${f.item.title} (#${f.item.id}), ${f.item.state}, ${mainFacts(f).join(', ')}`;
  const rows = f.conflicts?.rows.map((r) => `${r.lead} #${r.id} ${r.title}${r.note ? `, ${r.note}` : ''}`) ?? [];
  const lines = f.lines.map((l) => l.map((x) => x.text).join(', '));
  return [head, ...lines, ...(f.conflicts ? [f.conflicts.heading] : []), ...rows].join('. ');
}
