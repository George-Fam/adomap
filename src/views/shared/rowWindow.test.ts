import { describe, expect, it } from 'vitest';
import { keptRows, rowOffsets, rowsToDraw, scrollToHold } from './rowWindow';

const keys = Array.from({ length: 5000 }, (_, i) => `r${i}`);

describe('rowsToDraw', () => {
  it('draws the rows around the visible part and the kept row, however long the list', () => {
    const offsets = rowOffsets(keys, new Map([['r1', 70]]), 35);
    const { rows, after } = rowsToDraw(offsets, 70_000, 700, new Set([0]));
    expect(rows.length).toBeLessThan(60);
    expect(rows[0]).toEqual({ index: 0, gap: 0 });
    const drawn = rows.map((r) => r.index);
    expect(drawn).toContain(2000);
    expect(drawn).toContain(2018);
    const height = rows.reduce((sum, r) => sum + r.gap + 35, 0) + after;
    expect(height).toBe(offsets.at(-1));
  });
  it('fills the box when the list gets shorter than the scroll position', () => {
    const { rows, after } = rowsToDraw(rowOffsets(keys.slice(0, 30), new Map(), 35), 70_000, 700, new Set([0]));
    expect(rows.at(-1)?.index).toBe(29);
    expect(rows.length).toBeGreaterThanOrEqual(20);
    expect(after).toBe(0);
  });
});

describe('keptRows', () => {
  it('keeps the focused row and the tab stops around it, first and last included', () => {
    const kept = (focused: number, tabbable: number, stops = [0, 40, 80, 120, 160]) =>
      [...keptRows(200, (i) => stops.includes(i), focused, tabbable)].sort((a, b) => a - b);
    expect(kept(85, 85)).toEqual([0, 80, 85, 120, 160]);
    expect(kept(80, 60)).toEqual([0, 40, 60, 80, 120, 160]);
    expect(kept(3, 3, [])).toEqual([3]);
  });
});

describe('scrollToHold', () => {
  const view = { top: 100, bottom: 700 };
  it('keeps the top row where it was when rows above it change height', () => {
    expect(scrollToHold(view, { row: { top: 150, bottom: 190 }, at: -20 }, null)).toBe(70);
    expect(scrollToHold(view, null, null)).toBe(0);
  });
  it('brings the row just moved to back into view when the rows around it turn out taller', () => {
    expect(scrollToHold(view, null, { top: 940, bottom: 977 })).toBe(277);
    expect(scrollToHold(view, null, { top: 60, bottom: 97 })).toBe(-40);
    expect(scrollToHold(view, { row: { top: 100, bottom: 140 }, at: 0 }, { top: 300, bottom: 340 })).toBe(0);
    expect(scrollToHold(view, null, { top: 650, bottom: 1400 })).toBe(550);
  });
});
