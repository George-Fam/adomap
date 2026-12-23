import { useEffect, useState } from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { MapColumn } from '../../domain/mapModel';
import { columnEnd, columnStart, currentIndex, time } from '../../domain/sprints';
import type { Snooze, SnoozeKind } from '../../state/projectPrefs';
import { nextColumn } from './model';

export type Snoozes = Readonly<Record<string, Snooze>>;

export interface SnoozeOption {
  kind: SnoozeKind;
  // Null keeps the choice visible but disabled in the menu when no date or changed timestamp is available.
  snooze: Snooze | null;
}

const WEEKS = 2;

// Timed snoozes run on the real local day, not snapshot time, because loaded data can be an old cache.
// Every timed snooze ends at local midnight, so the day is enough and the page re-renders only when the day changes.
export function today(): string {
  const d = new Date();
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).toISOString();
}

export function useToday(): string {
  const [day, setDay] = useState(today);
  useEffect(() => {
    const timer = setInterval(() => setDay(today()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return day;
}

const iso = (t: number | null): string | null => (t === null ? null : new Date(t).toISOString());

function dated(kind: SnoozeKind, until: string | null): SnoozeOption {
  return { kind, snooze: until === null ? null : { kind, until, changed: null } };
}

export function sprintOption(columns: readonly MapColumn[], now: string): SnoozeOption {
  const next = columns[nextColumn(columns, now)];
  if (next) return dated('sprint', iso(columnStart(next)));
  const current = columns[currentIndex(columns, now)];
  return dated('sprintEnd', current ? iso(columnEnd(current)) : null);
}

// Truncates to local midnight two weeks from now so the item returns at the start of that day.
export function weeksOption(now: string): SnoozeOption {
  const d = new Date(now);
  return dated('weeks', iso(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7 * WEEKS).getTime()));
}

export function changeOption(it: WorkItem): SnoozeOption {
  return { kind: 'change', snooze: it.changed === null ? null : { kind: 'change', until: null, changed: it.changed } };
}

// Compares only the item's own changed timestamp; edits to children do not wake it.
export function isSnoozed(s: Snooze, it: WorkItem, now: string): boolean {
  if (s.kind === 'change') return time(it.changed) !== null && time(it.changed) === time(s.changed);
  const until = time(s.until);
  return until !== null && Date.parse(now) < until;
}

export function activeSnoozes(all: Snoozes, byId: ReadonlyMap<number, WorkItem>, now: string): Map<number, Snooze> {
  const out = new Map<number, Snooze>();
  for (const [key, s] of Object.entries(all)) {
    const it = byId.get(Number(key));
    if (it && isSnoozed(s, it, now)) out.set(it.id, s);
  }
  return out;
}

// Prunes ended snoozes for loaded items, but keeps entries for unloaded items (e.g. another team's view).
export function withSnooze(
  all: Snoozes,
  id: number,
  snooze: Snooze | null,
  byId: ReadonlyMap<number, WorkItem>,
  now: string,
): Snoozes {
  const kept = Object.entries(all).filter(([key, s]) => {
    const it = byId.get(Number(key));
    return Number(key) !== id && (!it || isSnoozed(s, it, now));
  });
  return Object.fromEntries(snooze ? [...kept, [String(id), snooze]] : kept);
}

export function bySoonestBack(a: Snooze, b: Snooze): number {
  const at = (s: Snooze): number => time(s.until) ?? Number.MAX_SAFE_INTEGER;
  return at(a) - at(b);
}
