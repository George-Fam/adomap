/** CSV text (RFC 4180) for the exports. Pure: the caller decides where the text goes. */
import { cellText, type TableColumn, type TableRow } from '../tableModel';

/** The UTF-8 byte order mark: Excel needs it to read UTF-8 (put it first when `bom` is set). */
export const BOM = '﻿';

export interface CsvTable {
  columns: readonly string[];
  rows: readonly (readonly string[])[];
}

export interface CsvOptions {
  /** Start with a UTF-8 byte order mark, for Excel. Default false. */
  bom?: boolean;
}

/** A field, quoted when it holds a comma, a quote, a CR or an LF. */
export function csvField(value: string): string {
  return /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

/** A header row, then the rows; CRLF line ends, as RFC 4180 has them, and a final CRLF. */
export function toCsv(table: CsvTable, options: CsvOptions = {}): string {
  const lines = [table.columns, ...table.rows].map((r) => r.map(csvField).join(','));
  return (options.bom === true ? BOM : '') + lines.map((l) => `${l}\r\n`).join('');
}

/** The Table view's rows as `{columns, rows}`: the same columns, in the order of `rows` (the visible ones). */
export function tableToCsvTable(columns: readonly TableColumn[], rows: readonly TableRow[]): CsvTable {
  return {
    columns: columns.map((c) => c.label),
    rows: rows.map((r) => columns.map((c) => cellText(r, c.key))),
  };
}
