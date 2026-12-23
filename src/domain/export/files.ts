import type { CsvTable } from './csv';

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

export function isoDay(date: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())}`;
}

export function exportFileName(project: string | null | undefined, kind: string, date: Date, type = 'csv'): string {
  return `${slug(project ?? '', 'adomap')}-${slug(kind, 'table')}-${isoDay(date)}.${type}`;
}

export function toTsv(table: CsvTable): string {
  const cell = (v: string): string => v.replace(/[\t\r\n]+/g, ' ');
  return [table.columns, ...table.rows].map((r) => r.map(cell).join('\t')).join('\n');
}
