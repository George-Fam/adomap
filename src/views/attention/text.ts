import type { WorkItem } from '../../api/generated/WorkItem';
import type { SnoozeKind } from '../../state/projectPrefs';
import type { BlockedRow } from '../blockers/model';
import type { Risk } from '../../domain/due';
import { isoDay, plural, shortDate } from '../shared/format';
import type { ReasonKey } from './rank';

const capital = (s: string): string => s.charAt(0).toUpperCase() + s.slice(1);

export function reasonText(key: ReasonKey, detail: string): string {
  if (key === 'stale') return `No change for ${detail}`;
  if (key === 'leftIn') return `Left in ${detail}`;
  return capital(detail);
}

export function heldReason(kind: 'blocked' | 'dependency', r: Pick<BlockedRow, 'item' | 'age'>): string {
  const age = r.age === null ? '' : ` ${plural(r.age, 'day')}`;
  if (kind === 'dependency') return age ? `External dependency, open${age}` : 'External dependency';
  const why = (r.item.blocked_reason ?? '').trim();
  return why ? `Blocked${age}: ${why}` : `Blocked${age}`;
}

// A row can stand for a task inside it that is not listed itself: that task is then named.
export function riskReason({ pred, succ, neededBy, target, days }: Risk, row: number, shownAt?: string): string {
  const by = shownAt === undefined ? isoDay(neededBy.date) : shortDate(neededBy.date, shownAt);
  const ends = target.sprint === null ? 'target is' : 'sprint ends';
  const text = `Needed by ${by} for #${succ}, ${ends} ${plural(days, 'day')} later`;
  return pred === row ? text : `#${pred} inside: ${text.charAt(0).toLowerCase()}${text.slice(1)}`;
}

// Checks grouped under the zero-hit filter when they have no matches.
export const MINOR = new Set<ReasonKey>(['notStarted', 'doneLate', 'noOwner', 'mismatch', 'blockedNoReason']);

export const FILTERS: ReadonlyArray<{ key: ReasonKey; label: string; hint: string }> = [
  { key: 'late', label: 'Late', hint: 'Past target date, or no target date and sprint ended' },
  { key: 'stale', label: 'Stale', hint: 'In progress with no change for' },
  { key: 'noEstimate', label: 'Missing estimate', hint: 'Open cards without points on the card or below' },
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

export const NEARLY = {
  label: 'Nearly done',
  hint: 'Open parent items at least 80% done, fewest items left first (not in All)',
  nothingLeft: 'Nothing left below',
  more: (n: number): string => `and ${n} more`,
};

export const SNOOZED = {
  label: 'Snoozed',
  hint: 'Hidden from other filters, soonest back first',
};

export const SNOOZE = {
  action: 'Snooze',
  actionFor: (it: Pick<WorkItem, 'id' | 'title'>): string => `Snooze #${it.id} ${it.title}`,
  kinds: {
    sprint: 'Until next sprint',
    sprintEnd: 'Until this sprint ends',
    change: 'Until it changes',
    weeks: 'For 2 weeks',
  } satisfies Record<SnoozeKind, string>,
  cannot: {
    sprint: 'no sprint dates',
    sprintEnd: 'no sprint dates',
    change: 'no changed date',
    weeks: 'no date',
  } satisfies Record<SnoozeKind, string>,
  whyBefore: 'Why it was here',
  noReason: 'No longer needs attention',
  here: (n: number): string => `Show ${plural(n, 'snoozed item')}`,
  back: 'Comes back',
  onChange: 'When it changes',
  bringBack: 'Bring back now',
  bringBackFor: (it: Pick<WorkItem, 'id' | 'title'>): string => `Bring back #${it.id} ${it.title} now`,
};

export const ALL = {
  label: 'All',
  hint: 'Sorted by open items waiting on it, then days late, then days without a change (in progress only)',
};

export const HELD = {
  label: 'Held up',
  hint: 'Blocked or waiting on someone outside the team, longest first',
  blocked: 'Blocked items',
  dependencies: 'External dependencies',
  closedLabel: 'Closed external dependencies',
  closed: (n: number): string => `${n} closed`,
  others: (n: number): string => `${plural(n, 'other open item')} there`,
  both: (n: number): string => `${plural(n, 'item is', 'items are')} in both lists and counted once.`,
  noBlocked: 'Nothing is blocked.',
  noDeps: 'No open external dependencies.',
  guideBlocked: 'Open Profile → States and select Blocked for each state that means blocked.',
  guideDeps: 'Open Profile → Types and select External for each type that represents work outside the team.',
  guideBoth:
    'Open Profile. Under States, select Blocked for each state that means blocked. Under Types, select External for each type that represents work outside the team.',
};

export const COLUMNS = { item: 'Item', state: 'State', waiting: 'Waiting on it' };
export const WHY = 'Why it is here';
export const NONE = 'None';
export const NO_POINTS = 'No points';
export const TARGET_DATE = 'Target date';
export const HEADS = {
  assignee: 'Assignee',
  sprint: 'Sprint',
  priority: 'Priority',
  left: 'Left to do',
  below: 'Open below',
  inState: 'In this state for',
  parent: 'Where',
  due: 'Was due',
  lateBy: 'Late by',
  unchanged: 'No change for',
  closed: 'Closed',
  disagree: 'What disagrees',
  reason: 'Reason',
  blockedFor: 'Blocked for',
  owner: 'Owner',
  openFor: 'Open for',
  target: 'Target date',
  done: 'Done',
  whatIsLeft: 'What is left',
};

export const under = (parent: string): string => `under ${parent}`;

export const QUIET = { hint: 'These checks found nothing', check: 'Check', looksFor: 'What it looks for' };
export const quietLabel = (n: number): string => `${plural(n, 'check')} with 0`;

export const STALE_AFTER = 'Stale after';

export const EMPTY = {
  all: 'Nothing needs attention right now.',
  other: 'Nothing here.',
  asleep: 'All items here are snoozed. Open Snoozed to see them.',
} as Record<string, string> & { other: string; asleep: string };

export function undatedNote(n: number): string {
  return `${plural(n, 'open item has', 'open items have')} no target date and no sprint with dates; lateness is unknown.`;
}

export function moreRows(n: number, left: number): string {
  return `Show ${n} more of ${left}`;
}

export function notChecked(off: ReadonlyArray<{ title: string; needs: string }>): string {
  return `Not checked: ${off.map((r) => `${r.title} (needs ${r.needs})`).join(', ')}. Set missing fields in Profile.`;
}
