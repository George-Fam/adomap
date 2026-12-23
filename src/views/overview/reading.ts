import type { LoadedMark, MarkStore } from '../../api/client';
import type { ReadMark } from '../../api/generated/ReadMark';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import { changesBetween, comparable } from '../../domain/overview/changes';
import type { ViewContext } from '../contract';
import { dayMonth, plural } from '../shared/format';
import { forecastNow, itemsNow, setupOf } from './forecastLines';
import { cannotAssess, changeLines, type Line } from './changeLines';

export interface MarkPlace {
  store: MarkStore;
  projectId: string;
  team: string;
  overlay: ProjectOverlay;
  // Of the data on screen.
  fetchedAt: number | null;
}

export type Reading =
  { kind: 'message'; text: string } | { kind: 'changes'; lines: Line[]; notAssessed: string | null; mark: ReadMark };

export const NO_COPY = 'Cannot assess: adomap cannot keep a copy to compare with here.';
export const FIRST_VISIT =
  'Nothing to compare with yet. Select Mark as read: from then on, this panel shows what changed.';
const OTHER_RULES =
  'Cannot assess: the profile or the project filter changed since you last read this. Select Mark as read to start again.';
const OLDER_DATA = 'Cannot assess: this data is older than what you last read. Select Refresh.';

function keptNow(ctx: ViewContext): Pick<ReadMark, 'items' | 'sprints'> {
  return {
    items: itemsNow(ctx),
    sprints: [...ctx.sprints.values()].flatMap(({ path, name, start, finish }) =>
      path === null ? [] : [{ path, name, start, finish }],
    ),
  };
}

export function newMark(ctx: ViewContext, overlay: ProjectOverlay, now: Date): ReadMark {
  const { outcome } = forecastNow(ctx);
  return {
    format: 1,
    read_at: now.toISOString(),
    as_of: ctx.asOf,
    rules: comparable(ctx.profile, overlay),
    // Without the reason a date is missing: that text is not needed later.
    forecast: { outcome: outcome.kind === 'none' ? { kind: 'none' } : outcome, measure: setupOf(ctx).measure },
    ...keptNow(ctx),
  };
}

export function readingOf(ctx: ViewContext, overlay: ProjectOverlay, loaded: LoadedMark): Reading {
  if (!loaded.canKeep) return { kind: 'message', text: NO_COPY };
  const { mark } = loaded;
  if (mark === null) return { kind: 'message', text: FIRST_VISIT };
  if (mark.rules !== comparable(ctx.profile, overlay)) return { kind: 'message', text: OTHER_RULES };
  if (Date.parse(ctx.asOf) < Date.parse(mark.as_of)) return { kind: 'message', text: OLDER_DATA };
  const lines = changeLines(changesBetween(mark, keptNow(ctx)), ctx);
  return { kind: 'changes', lines, notAssessed: cannotAssess(ctx), mark };
}

// Read aloud once after a new reading or new data; the list itself is not.
export function spokenText(r: Reading, now: Date): string {
  if (r.kind === 'message') return r.text;
  const n = r.lines.reduce((sum, l) => sum + l.count, 0);
  return `${n === 0 ? 'No item changed' : plural(n, 'change')} ${sinceText(r.mark.read_at, now)}.`;
}

const two = (n: number): string => String(n).padStart(2, '0');

export function sinceText(iso: string, now: Date): string {
  const d = new Date(iso);
  const year = d.getFullYear() === now.getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `since ${dayMonth(d)}${year}, ${two(d.getHours())}:${two(d.getMinutes())}`;
}
