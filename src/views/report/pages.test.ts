import { describe, expect, it } from 'vitest';
import { cutRows, roadmapPages } from './pages';
import type { RoadmapBar, RoadmapGroup } from './roadmap';

const group = (title: string): RoadmapGroup => ({ kind: 'group', title, meta: '' });
const card = (title: string, first: number, last = first): RoadmapBar => ({
  kind: 'card',
  title,
  category: 'proposed',
  span: { first, last },
  pct: 0,
  blocked: 0,
  unplanned: 0,
  target: null,
});
const titles = (rows: ReadonlyArray<{ title: string }>): string => rows.map((r) => r.title).join(' ');
const columns = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `S${i + 1}`, dates: '', current: false }));

describe('Roadmap pages', () => {
  it('repeat the group on the next page and never end with a group title', () => {
    const rows = [group('A'), card('a1', 0), card('a2', 0), card('a3', 0), group('B'), card('b1', 0)];
    expect(cutRows(rows, 3).map(titles)).toEqual(['A a1 a2', 'A a3', 'B b1']);
    expect(cutRows(rows, 6).map(titles)).toEqual(['A a1 a2 a3 B b1']);
  });

  it('are cut between sprints in equal parts, without the empty ones', () => {
    const rows = [card('early', 2, 3), card('long', 3, 12), card('late', 12)];
    const pages = roadmapPages({ columns: columns(20), rows }, 2, 6);
    expect(pages.map((p) => [p.first, p.last, titles(p.rows), p.from, p.to])).toEqual([
      [2, 7, 'early long', 1, 2],
      [8, 12, 'early long', 1, 2],
      [8, 12, 'late', 3, 3],
    ]);
  });
});
