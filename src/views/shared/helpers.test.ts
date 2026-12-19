import { describe, expect, it, vi } from 'vitest';
import { eventDay } from './format';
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

describe('eventDay', () => {
  it('shows the local day of the instant, with no midnight rule', () => {
    vi.stubEnv('TZ', 'UTC');
    expect(eventDay('2026-01-15T00:00:00Z')).toBe('2026-01-15');
    expect(eventDay('2026-01-15T00:00:01Z')).toBe('2026-01-15');
    vi.stubEnv('TZ', 'America/Los_Angeles');
    expect(eventDay('2026-01-15T00:00:00Z')).toBe('2026-01-14');
    expect(eventDay('2026-01-15T00:00:01Z')).toBe('2026-01-14');
    vi.unstubAllEnvs();
  });
});
