import { plural } from '../shared/format';
import type { ReasonKey } from './rank';

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function reasonText(key: ReasonKey, detail: string): string {
  if (key === 'stale') return `No change for ${detail}`;
  if (key === 'leftIn') return `Left in ${detail}`;
  return capital(detail);
}

export const FILTERS: ReadonlyArray<{ key: ReasonKey; label: string; hint: string }> = [
  { key: 'late', label: 'Late', hint: 'Past target date, or no target date and sprint ended' },
  { key: 'stale', label: 'Stale', hint: 'In progress with no change for' },
  { key: 'noEstimate', label: 'Missing estimate', hint: 'Open cards without points' },
  { key: 'orphan', label: 'Orphans', hint: 'Cards not under a parent group' },
  { key: 'notStarted', label: 'Not started', hint: 'Cards in the current sprint not started yet' },
  { key: 'doneLate', label: 'Done late', hint: 'Closed after sprint end (last 2 sprints)' },
  { key: 'noOwner', label: 'Missing assignee', hint: 'Open cards in this or the next sprint with no assignee' },
  {
    key: 'mismatch',
    label: 'Parent and child disagree',
    hint: 'Done with open work below, or not started while all work below is done',
  },
  { key: 'blockedNoReason', label: 'Blocked without a reason', hint: 'Blocked with no reason given' },
];

export const NEXT = {
  label: "What's next",
  hint: 'Ready cards not in a sprint, in backlog order (not in All)',
};

export const ALL = {
  label: 'All',
  hint: 'Sorted by open items waiting on it, then days late, then days without a change (in progress only)',
};

export const COLUMNS = { item: 'Item', state: 'State', waiting: 'Waiting on it' };
export const WHY = 'Why it is here';
export const STALE_AFTER = 'Stale after';

export const EMPTY = {
  all: 'Nothing needs attention right now.',
  other: 'Nothing here.',
} as Record<string, string> & { other: string };

export function undatedNote(n: number): string {
  return `${plural(n, 'open item has', 'open items have')} no target date and no sprint with dates; lateness is unknown.`;
}

export function moreRows(n: number, left: number): string {
  return `Show ${n} more of ${left}`;
}

export function notChecked(off: ReadonlyArray<{ title: string; needs: string }>): string {
  return `Not checked: ${off.map((r) => `${r.title} (needs ${r.needs})`).join(', ')}. Set missing fields in Profile.`;
}
