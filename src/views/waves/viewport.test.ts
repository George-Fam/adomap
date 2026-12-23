import { describe, expect, it } from 'vitest';
import { fitLane, keepsPlace } from './viewport';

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

  it('gives every row the text size of the shortest row but lets taller rows show more title lines', () => {
    const short = fitLane(55);
    const tall = fitLane(300, 55);
    expect(tall.k).toBe(short.k);
    expect(tall.inline).toBe(false);
    expect(tall.lines).toBeGreaterThan(short.lines);
    expect(fitLane(55, 55)).toEqual(short);
  });

  it('keeps the shortest row text size in rows that could be inline alone', () => {
    const tall = fitLane(120, 30);
    expect(tall.k).toBe(0);
    expect(tall.inline).toBe(false);
    expect(fitLane(30, 30).inline).toBe(true);
  });
});

describe('keepsPlace', () => {
  it('saves the place of a whole board only, never of a board that focus is asked for on or that is empty', () => {
    expect(keepsPlace(false, false, 9)).toBe(true);
    expect(keepsPlace(null, false, 9)).toBe(true);
    expect(keepsPlace(null, true, 9)).toBe(false);
    expect(keepsPlace(true, true, 9)).toBe(false);
    expect(keepsPlace(true, false, 0)).toBe(false);
    expect(keepsPlace(true, false, 9)).toBe(false);
    expect(keepsPlace(null, false, 0)).toBe(false);
    expect(keepsPlace(false, false, 0)).toBe(false);
  });
});
