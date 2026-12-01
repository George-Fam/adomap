import { describe, expect, it } from 'vitest';
import { arrowPath, dependencyChain, hexColor } from './helpers';

describe('dependencyChain', () => {
  it('follows both directions but not siblings', () => {
    const edges = [
      [1, 2],
      [2, 3],
      [4, 3],
    ] as const;
    expect([...dependencyChain(2, edges)].sort()).toEqual([1, 2, 3]);
  });
});

describe('arrowPath and hexColor', () => {
  it('starts at the right edge and ends at the left edge', () => {
    const d = arrowPath({ left: 0, top: 0, width: 10, height: 10 }, { left: 100, top: 20, width: 10, height: 10 });
    expect(d.startsWith('M10 5 ')).toBe(true);
    expect(d.endsWith(' 100 25')).toBe(true);
  });
  it('validates colours', () => {
    expect(hexColor('FF7B00')).toBe('#FF7B00');
    expect(hexColor('red;x')).toBeNull();
  });
});
