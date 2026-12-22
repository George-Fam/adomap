import { describe, expect, it } from 'vitest';
import type { HistoryItem } from '../../api/generated/HistoryItem';
import type { HistorySnapshot } from '../../api/generated/HistorySnapshot';
import { noPoints } from './unit';

const hist = (id: number, points: number | null, state_category: HistoryItem['state_category'] = 'proposed') =>
  ({ id, item_type: 'Story', points, state_category }) as HistoryItem;
const snap = (...items: HistoryItem[]) => [{ instant: 'x', past: true, items }] as unknown as HistorySnapshot[];
const all = () => true;

describe('noPoints', () => {
  it('is true when counted items exist and none has points', () => {
    expect(noPoints(snap(hist(1, null), hist(2, 0)), all)).toBe(true);
    expect(noPoints(snap(hist(1, null), hist(2, 3)), all)).toBe(false);
    expect(noPoints(snap(), all)).toBe(false);
  });

  it('ignores removed items, as the charts do', () => {
    expect(noPoints(snap(hist(1, null), hist(2, 8, 'removed')), all)).toBe(true);
    expect(noPoints(snap(hist(2, 8, 'removed')), all)).toBe(false);
  });
});
