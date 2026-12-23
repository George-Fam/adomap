import { describe, expect, it } from 'vitest';
import { arrowPath } from '../shared/helpers';
import { wavesArrowPath, type SameWave } from './arrows';

const card = (left: number, top: number) => ({ left, top, width: 100, height: 40 });
const same = (fromSub: number, toSub: number, rightRoom = 20): SameWave => ({
  fromSub,
  toSub,
  subGap: 10,
  rowGap: 6,
  rightRoom,
});

describe('wavesArrowPath', () => {
  it('keeps the usual curve between cards of different waves', () => {
    const a = card(0, 0);
    const b = card(300, 80);
    expect(wavesArrowPath(a, b, null)).toBe(arrowPath(a, b));
  });

  it('loops through the gutter right of one sub-column and stays inside it', () => {
    const d = wavesArrowPath(card(10, 0), card(10, 90), same(0, 0, 10));
    expect(d.startsWith('M110 20 C')).toBe(true);
    expect(d.endsWith('110 110')).toBe(true);
    const x = Number(d.match(/C(\S+) /)?.[1]);
    expect(0.75 * (x - 110)).toBeLessThanOrEqual(5.1);
    expect(x).toBeGreaterThan(110);
  });

  it('stays in the gap between neighbouring sub-columns, in both directions', () => {
    expect(wavesArrowPath(card(0, 0), card(110, 90), same(0, 1))).toBe('M100 20 C105 20 105 110 110 110');
    expect(wavesArrowPath(card(110, 0), card(0, 90), same(1, 0))).toBe('M110 20 C105 20 105 110 100 110');
  });

  it('crosses a middle sub-column along the gap between rows', () => {
    expect(wavesArrowPath(card(0, 0), card(220, 90), same(0, 2))).toBe(
      'M100 20 L105 20 L105 43 L215 43 L215 110 L220 110',
    );
    expect(wavesArrowPath(card(220, 0), card(0, 90), same(2, 0))).toBe(
      'M220 20 L215 20 L215 43 L105 43 L105 110 L100 110',
    );
  });
});
