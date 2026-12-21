import { describe, expect, it } from 'vitest';
import type { Profile } from '../../api/generated/Profile';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { TableData } from '../../views/shared/chart/legacy/table';
import { workItem } from '../../testing/workItem';
import { buildMap } from '../mapModel';
import { cellText, tableColumns, tableRows } from '../tableModel';
import { links } from '../workspace';
import { BOM, csvField, tableToCsvTable, toCsv } from './csv';

describe('csv', () => {
  it('quotes commas, quotes, newlines and leaves plain text alone', () => {
    expect(csvField('plain text')).toBe('plain text');
    expect(csvField('a,b')).toBe('"a,b"');
    expect(csvField('say "hi"')).toBe('"say ""hi"""');
    expect(csvField('two\nlines')).toBe('"two\nlines"');
    expect(csvField('cr\rlf')).toBe('"cr\rlf"');
    expect(csvField('')).toBe('');
  });

  it('writes a header row, CRLF line ends and an optional BOM', () => {
    const t = {
      columns: ['A', 'B,C'],
      rows: [
        ['1', 'x "y"'],
        ['é', ''],
      ],
    };
    expect(toCsv(t)).toBe('A,"B,C"\r\n1,"x ""y"""\r\né,\r\n');
    expect(toCsv(t, { bom: true })).toBe(BOM + toCsv(t));
    expect(toCsv({ columns: ['A'], rows: [] })).toBe('A\r\n');
  });

  it('takes a chart table fallback as it is', () => {
    const data: TableData = { caption: 'Burndown', columns: ['Day', 'Left'], rows: [['2026-01-05', '12']] };
    expect(toCsv(data)).toBe('Day,Left\r\n2026-01-05,12\r\n');
  });
});

describe('table export', () => {
  const profile = {
    name: 'Synthetic',
    levels: [
      { name: 'Features', types: ['Feature'] },
      { name: 'Stories', types: ['Story'] },
    ],
    hidden_types: [],
    hidden_states: [],
    blocked_states: [],
    dependency_types: [],
    fields: { points: 'Points', priority: 'Priority' },
  } as unknown as Profile;
  const snapshot = {
    items: [
      workItem(1, { item_type: 'Feature', title: 'F' }),
      workItem(2, { parent: 1, title: 'Needs, "care"', points: 5, priority: 2, assignee: 'Ada' }),
      workItem(3, { parent: 1 }),
    ],
    dependencies: [{ predecessor: 2, successor: 3 }],
    iterations: [],
    warnings: [],
    calendar: null,
  } as unknown as Snapshot;
  const model = buildMap(snapshot, profile);
  const rows = tableRows(model, links(model));

  it('has the columns the Table view shows, in order', () => {
    expect(tableColumns(model, profile).map((c) => c.label)).toEqual([
      'ID',
      'Title',
      'Type',
      'Features',
      'State',
      'Iteration',
      'Assignee',
      'Points',
      'Priority',
      'Wave',
      'Waits on',
    ]);
    const bare = { ...profile, fields: {} } as unknown as Profile;
    const noWaves = buildMap({ ...snapshot, dependencies: [] }, bare);
    expect(tableColumns(noWaves, bare).map((c) => c.label)).toEqual([
      'ID',
      'Title',
      'Type',
      'Features',
      'State',
      'Iteration',
      'Assignee',
      'Waits on',
    ]);
  });

  it('writes the visible rows, with the cell text the view shows', () => {
    const cols = tableColumns(model, profile);
    const visible = rows.filter((r) => r.item.id === 2);
    const table = tableToCsvTable(cols, visible);
    expect(table.rows[0]).toEqual(cols.map((c) => cellText(visible[0]!, c.key)));
    expect(toCsv(table).split('\r\n')[1]).toBe('2,"Needs, ""care""",Story,F,New,Unplanned,Ada,5,2,W1,');
  });
});
