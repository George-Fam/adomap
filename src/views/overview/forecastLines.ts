import type { KeptItem } from '../../api/generated/KeptItem';
import type { KeptOutcome } from '../../api/generated/KeptOutcome';
import type { ReadMark } from '../../api/generated/ReadMark';
import { forecastSetup, outcomeOf, splitDays, type Setup, type Split } from '../../domain/overview/forecastChange';
import { keptItems } from '../../domain/overview/changes';
import { day } from '../../domain/pace/forecast';
import { leftOutText } from '../../domain/pace/teamUnit';
import { localDayStart } from '../../domain/sprints';
import type { ViewContext } from '../contract';
import { plural } from '../shared/format';

const setups = new WeakMap<ViewContext, Setup>();
const nows = new WeakMap<ViewContext, ReturnType<typeof outcomeOf>>();

function once<T>(map: WeakMap<ViewContext, T>, ctx: ViewContext, make: () => T): T {
  const known = map.get(ctx);
  if (known !== undefined) return known;
  const made = make();
  map.set(ctx, made);
  return made;
}

export const setupOf = (ctx: ViewContext): Setup =>
  once(setups, ctx, () => forecastSetup(ctx, [...ctx.byId.values()].filter(ctx.isOwn)));

export const itemsNow = (ctx: ViewContext): KeptItem[] =>
  keptItems(ctx.byId.values(), ctx.isOwn, ctx.profile, ctx.forecastTeams?.owner);

// Kept per context: the panel and Mark as read need the same result.
export const forecastNow = (ctx: ViewContext): ReturnType<typeof outcomeOf> =>
  once(nows, ctx, () => outcomeOf(setupOf(ctx), itemsNow(ctx)));

export interface ForecastText {
  level: string | null;
  now: string | null;
  // YYYY-MM-DD, when `now` is a date.
  day: string | null;
  was: string;
  split: string | null;
  notes: string[];
}

const UNSPLIT = 'Days not split:';

function nameOf(o: KeptOutcome, asOf: string): string | null {
  if (o.kind === 'date') return day(localDayStart(o.day) ?? 0, Date.parse(asOf));
  if (o.kind === 'beyond') return 'not within 100 sprints';
  return o.kind === 'done' ? 'nothing left to do' : null;
}

// A sentence of its own unless both are dates: "2 May 2027 was not within 100 sprints" reads as one statement.
export function wasText(now: KeptOutcome, was: KeptOutcome, asOf: string): string {
  const [a, b] = [nameOf(now, asOf), nameOf(was, asOf)];
  if (b === null) return '. No date at your last reading.';
  if (a === b) return ' as before';
  return now.kind === 'date' && was.kind === 'date' ? ` was ${b}` : `. At your last reading: ${b}.`;
}

const direction = (n: number): string => (n > 0 ? 'later' : 'earlier');

export function splitText({ total, items, history }: Split): string | null {
  if (items === 0 && history === 0) return null;
  const mixed = items * history < 0;
  const part = (n: number, from: string): string =>
    n === 0 ? `none from ${from}` : `${Math.abs(n)}${mixed ? ` ${direction(n)}` : ''} from ${from}`;
  const parts = `${part(items, 'item changes')}, ${part(history, 'new pace history')}`;
  return `${total === 0 ? 'Same date' : `${plural(Math.abs(total), 'day')} ${direction(total)}`}: ${parts}.`;
}

// Two simulations, with a pause between them so that typing and scrolling go on.
export async function forecastText(
  ctx: ViewContext,
  mark: ReadMark,
  pause: () => Promise<void>,
): Promise<ForecastText> {
  const setup = setupOf(ctx);
  const { outcome: now, leftOut } = forecastNow(ctx);
  const { outcome: was, measure } = mark.forecast;
  const text: ForecastText = {
    level: setup.level === ctx.model.cardLevel ? null : (ctx.profile.levels[setup.level]?.name ?? null),
    now: nameOf(now, ctx.asOf),
    day: now.kind === 'date' ? now.day : null,
    was: wasText(now, was, ctx.asOf),
    split: null,
    notes: leftOut > 0 && now.kind !== 'none' ? [leftOutText(leftOut)] : [],
  };
  if (now.kind === 'none') text.notes.push(`Cannot assess: ${now.why}`);
  if (now.kind !== 'date' || was.kind !== 'date') return text;
  if (measure !== setup.measure) {
    text.split = `${UNSPLIT} the unit or the level counted changed since then.`;
    return text;
  }
  await pause();
  const split = splitDays(was, outcomeOf(setup, mark.items).outcome, now);
  text.split = split ? splitText(split) : `${UNSPLIT} today's pace gives no date for the items as they were.`;
  return text;
}
