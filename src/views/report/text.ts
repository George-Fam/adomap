import { localDayStart } from '../../domain/sprints';
import { dayMonth } from '../shared/format';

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

export function dateRange(start: string | null, finish: string | null): string {
  const [a, b] = [localDayStart(start), localDayStart(finish)];
  if (a === null || b === null) return '';
  const [from, to] = [new Date(a), new Date(b)];
  const year = from.getFullYear() === to.getFullYear() ? '' : ` ${from.getFullYear()}`;
  return `${dayMonth(from)}${year} to ${dayMonth(to)} ${to.getFullYear()}`;
}

// Short enough for the head of a Roadmap column.
export function shortDates(start: string | null, finish: string | null): string {
  const [a, b] = [localDayStart(start), localDayStart(finish)];
  if (a === null || b === null) return '';
  const [from, to] = [new Date(a), new Date(b)];
  const same = from.getMonth() === to.getMonth() && from.getFullYear() === to.getFullYear();
  return `${same ? from.getDate() : dayMonth(from)}–${dayMonth(to)}`;
}

const two = (n: number): string => String(n).padStart(2, '0');

// With the offset: the file is read in other time zones too.
export function fetchedText(at: Date): string {
  const off = -at.getTimezoneOffset();
  const zone = `UTC${off < 0 ? '-' : '+'}${two(Math.floor(Math.abs(off) / 60))}:${two(Math.abs(off) % 60)}`;
  return `Data fetched ${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())} (${zone})`;
}
