import { describe, expect, it } from 'vitest';
import { fitLane } from './viewport';

describe('fitLane', () => {
  it('keeps normal text in tall rows and allows up to four title lines', () => {
    expect(fitLane(300)).toEqual({ k: 1, lines: 4, inline: false });
  });

  it('shrinks the text before dropping title lines', () => {
    const mid = fitLane(55);
    expect(mid.lines).toBe(2);
    expect(mid.k).toBeGreaterThan(0);
    expect(mid.k).toBeLessThan(1);
  });

  it('puts title and meta on one line in the shortest rows', () => {
    expect(fitLane(30).inline).toBe(true);
    expect(fitLane(30).lines).toBe(1);
  });

  it('never adds title lines as the row shrinks', () => {
    let prev = Infinity;
    for (let h = 300; h >= 20; h -= 1) {
      const { lines } = fitLane(h);
      expect(lines).toBeLessThanOrEqual(prev);
      prev = lines;
    }
  });

  it('never grows the text as the row shrinks', () => {
    let prev = Infinity;
    for (let h = 200; h >= 20; h -= 1) {
      const { k } = fitLane(h);
      expect(k).toBeLessThanOrEqual(prev);
      prev = k;
    }
  });
});
