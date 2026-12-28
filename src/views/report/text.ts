import { exactText, rangeText, type DateRef } from '../../domain/dates';
import { localDate } from '../../domain/sprints';

// By whole characters: half an emoji is no character any font can draw.
export function clip(text: string, max: number): string {
  const all = [...text];
  return all.length <= max
    ? text
    : `${all
        .slice(0, max - 1)
        .join('')
        .trimEnd()}…`;
}

// Under the title of the report, so it keeps the year.
export function dateRange(start: string | null, finish: string | null): string {
  const [a, b] = [localDate(start), localDate(finish)];
  return a === null || b === null ? '' : rangeText(a, b);
}

// Short enough for the head of a Roadmap column.
export function shortDates(start: string | null, finish: string | null, ref: DateRef): string {
  const [a, b] = [localDate(start), localDate(finish)];
  return a === null || b === null ? '' : rangeText(a, b, ref);
}

const two = (n: number): string => String(n).padStart(2, '0');

// With the offset: the file is read in other time zones too.
export function fetchedText(at: Date): string {
  const off = -at.getTimezoneOffset();
  const zone = `UTC${off < 0 ? '-' : '+'}${two(Math.floor(Math.abs(off) / 60))}:${two(Math.abs(off) % 60)}`;
  return `Data fetched ${exactText(at)} (${zone})`;
}
