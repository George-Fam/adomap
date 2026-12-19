import { describe, expect, it } from 'vitest';
import type { WorkItem } from '../../api/generated/WorkItem';
import { workItem } from '../../testing/workItem';
import { nextSort, sortRows, type TableRow } from './rows';
import { waveLabel } from '../shared/format';

const row = (id: number, over: Partial<TableRow> = {}, item: Partial<WorkItem> = {}): TableRow => ({
  item: workItem(id, { title: `T${id}`, item_type: 'Story', ...item }),
  groupTitle: 'G',
  groupIndex: 0,
  column: 0,
  columnName: 'S1',
  wave: null,
  inCycle: false,
  waits: [],
  ...over,
});

describe('table rows', () => {
  it('orders by group, column, wave, id by default', () => {
    const rows = [row(4, { column: 1 }), row(3, { groupIndex: 1 }), row(2, { wave: 1 }), row(1, { wave: 0 })];
    expect(sortRows(rows, null).map((r) => r.item.id)).toEqual([1, 2, 4, 3]);
  });

  it('sorts by a key, keeps empty values last and toggles', () => {
    const rows = [row(1, {}, { points: 3 }), row(2, {}, { points: null }), row(3, {}, { points: 5 })];
    const asc = nextSort(null, 'points');
    expect(sortRows(rows, asc).map((r) => r.item.id)).toEqual([1, 3, 2]);
    const desc = nextSort(asc, 'points');
    expect(desc.dir).toBe('desc');
    expect(sortRows(rows, desc).map((r) => r.item.id)).toEqual([3, 1, 2]);
  });

  it('labels waves', () => {
    expect(waveLabel({ wave: 0, inCycle: false })).toBe('W1');
    expect(waveLabel({ wave: null, inCycle: true })).toBe('Cycle');
    expect(waveLabel({ wave: null, inCycle: false })).toBe('After cycle');
  });
});
