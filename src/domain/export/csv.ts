import { cellText, type TableColumn, type TableRow } from '../tableModel';

// Excel needs a leading UTF-8 BOM to detect UTF-8.
export const BOM = '﻿';

export interface CsvTable {
  columns: readonly string[];
  rows: readonly (readonly string[])[];
}

export interface CsvOptions {
  bom?: boolean;
}

export function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

// RFC 4180 uses CRLF line endings, including a trailing CRLF.
export function toCsv(table: CsvTable, options: CsvOptions = {}): string {
  const lines = [table.columns, ...table.rows].map((r) => r.map(csvField).join(','));
  return (options.bom === true ? BOM : '') + lines.map((l) => `${l}\r\n`).join('');
}

export function tableToCsvTable(columns: readonly TableColumn[], rows: readonly TableRow[]): CsvTable {
  return {
    columns: columns.map((c) => c.label),
    rows: rows.map((r) => columns.map((c) => cellText(r, c.key))),
  };
}
