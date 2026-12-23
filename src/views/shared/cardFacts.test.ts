import { describe, expect, it } from 'vitest';
import { workItem } from '../../testing/workItem';
import { factLines, mainFacts, plainFacts } from './cardFacts';

const card = workItem(60, { title: 'Export', state: 'Active', assignee: 'Riley Sample', points: 13 });

describe('card facts', () => {
  it('keeps person, points and percent in this order', () => {
    expect(mainFacts({ item: card, pct: 0.456 })).toEqual(['Riley Sample', '13 pt', '46% done']);
  });

  it('says Unassigned, and leaves out points and percent a card does not have', () => {
    expect(mainFacts({ item: { ...card, assignee: null, points: null }, pct: null })).toEqual(['Unassigned']);
    expect(mainFacts({ item: { ...card, assignee: '', points: 0 }, pct: 0 })).toEqual([
      'Unassigned',
      '0 pt',
      '0% done',
    ]);
  });

  it('drops facts that do not apply, and lines left empty', () => {
    const a = { text: 'a' };
    expect(factLines([[null, a, false], [false], []])).toEqual([[a]]);
  });

  it('gives screen readers the same facts in the same order as one text', () => {
    const lines = [[{ text: 'Team A' }, { text: '1 blocked' }], [{ text: 'waits on 2' }]];
    expect(plainFacts({ item: card, pct: 0.46, lines })).toBe(
      'Export (#60), Active, Riley Sample, 13 pt, 46% done. Team A, 1 blocked. waits on 2',
    );
  });

  it('reads each conflict as one short sentence with the full title', () => {
    const conflicts = {
      heading: '2 planning conflicts',
      rows: [
        { lead: 'Waits on', id: 56, title: 'Store', note: 'same sprint' },
        { lead: 'Holds up', id: 58, title: 'Preview', note: null },
      ],
    };
    expect(plainFacts({ item: card, pct: null, lines: [], conflicts })).toBe(
      'Export (#60), Active, Riley Sample, 13 pt. 2 planning conflicts. Waits on #56 Store, same sprint. Holds up #58 Preview',
    );
  });
});
