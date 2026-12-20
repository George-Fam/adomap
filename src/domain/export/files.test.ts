import { describe, expect, it } from 'vitest';
import { exportFileName, isoDay, slug, toTsv } from './files';

describe('export file names', () => {
  it('slugs a project name and a kind', () => {
    expect(slug('Équipe Alpha / 2')).toBe('equipe-alpha-2');
    expect(slug('///', 'x')).toBe('x');
    expect(slug('a'.repeat(100)).length).toBe(60);
  });

  it('formats the local day with padding', () => {
    expect(isoDay(new Date(2026, 0, 5))).toBe('2026-01-05');
  });

  it('builds project-kind-date.csv, with fallbacks', () => {
    const d = new Date(2026, 11, 20);
    expect(exportFileName('My Project', 'table', d)).toBe('my-project-table-2026-12-20.csv');
    expect(exportFileName(null, 'Story points done per sprint', d)).toBe(
      'adomap-story-points-done-per-sprint-2026-12-20.csv',
    );
  });
});

describe('toTsv', () => {
  it('joins with tabs and newlines and flattens cell breaks', () => {
    expect(
      toTsv({
        columns: ['A', 'B'],
        rows: [
          ['1', 'x\ty'],
          ['2', 'l1\r\nl2'],
        ],
      }),
    ).toBe('A\tB\n1\tx y\n2\tl1 l2');
  });
});
