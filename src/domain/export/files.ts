/** File names and clipboard text for the exports. Pure. */
import type { CsvTable } from './csv';

/** Lowercase ASCII words joined by `-`: safe in a file name on every OS. Empty input gives `fallback`. */
export function slug(text: string, fallback = 'export'): string {
  const s = text
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return s === '' ? fallback : s;
}

/** `yyyy-mm-dd` of `date`, in local time. */
export function isoDay(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

/** `<project>-<kind>-<yyyy-mm-dd>.csv`: the project name and the day, nothing else. */
export function exportFileName(project: string | null | undefined, kind: string, date: Date): string {
  return `${slug(project ?? '', 'adomap')}-${slug(kind, 'table')}-${isoDay(date)}.csv`;
}

/** Tab-separated text, for pasting into a spreadsheet: tabs and line breaks inside a cell become spaces. */
export function toTsv(table: CsvTable): string {
  const cell = (v: string): string => v.replace(/[\t\r\n]+/g, ' ');
  return [table.columns, ...table.rows].map((r) => r.map(cell).join('\t')).join('\n');
}
