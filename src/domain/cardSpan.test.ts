import { describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../api/generated/WorkItem';
import { workItem } from '../testing/workItem';
import { byDate, itemsSpanFinder, withSpanColumns } from './cardSpan';
import { mapColumns, type MapModel } from './mapModel';
import { childrenIndex } from './workspace';

vi.stubEnv('TZ', 'UTC');

const sprint = (name: string, start: string | null = null, finish: string | null = null) => ({
  path: `P\\${name}`,
  name,
  start,
  finish,
});
const story = (id: number, iteration: string, p: Partial<WorkItem> = {}): WorkItem =>
  workItem(id, { parent: 1, iteration, ...p });

const modelOf = (card: WorkItem, columns = mapColumns([sprint('S1'), sprint('S2'), sprint('S3')])): MapModel => {
  const own = columns.findIndex((c) => c.path === card.iteration);
  const at = own < 0 ? columns.length - 1 : own;
  return {
    groupLevel: 0,
    cardLevel: 0,
    columns,
    groups: [{ item: null, cells: columns.map((_, i) => (i === at ? [card] : [])) }],
    waves: null,
    cycles: [],
    edges: [],
    openLinks: [],
  };
};
describe('withSpanColumns', () => {
  it('keeps an undated sprint only the items below a card use, and drops one nothing uses', () => {
    const card = workItem(1, { iteration: 'P' });
    const dated = sprint('S1', '2026-01-01T00:00:00Z', '2026-01-14T00:00:00Z');
    const model = modelOf(card, mapColumns([dated, sprint('Idle'), sprint('Later')]));
    const kids = childrenIndex([card, story(2, 'P\\Later')]);
    const shown = withSpanColumns(model, kids);
    expect(shown.columns.map((c) => c.name)).toEqual(['S1', 'Later', 'Unplanned']);
  });
});

describe('byDate', () => {
  it('orders dated sprints by date, moves their cards along, and puts undated ones after them', () => {
    const week = sprint('Week 8', '2026-02-16T00:00:00Z', '2026-02-20T00:00:00Z');
    const tide = sprint('Tide 1', '2025-09-01T00:00:00Z', '2025-09-19T00:00:00Z');
    const card = workItem(1, { iteration: 'P\\Week 8' });
    const model = modelOf(card, mapColumns([week, sprint('Later'), tide]));
    const shown = byDate(model);
    expect(shown.columns.map((c) => c.name)).toEqual(['Tide 1', 'Week 8', 'Later', 'Unplanned']);
    expect(shown.groups[0]?.cells).toEqual([[], [card], [], []]);
    expect(byDate(shown)).toBe(shown);
    const inOrder = modelOf(card, mapColumns([sprint('Backlog'), tide, week]));
    expect(byDate(inOrder)).toBe(inOrder);
  });
});

describe('withSpanColumns, between two used sprints', () => {
  it('drops an undated sprint nothing uses, also when a bar runs across it', () => {
    const card = workItem(1, { iteration: 'P' });
    const model = modelOf(card, mapColumns([sprint('U1'), sprint('U2'), sprint('U3')]));
    const shown = withSpanColumns(model, childrenIndex([card, story(2, 'P\\U1'), story(3, 'P\\U3')]));
    expect(shown.columns.map((c) => c.name)).toEqual(['U1', 'U3', 'Unplanned']);
  });
});

describe('itemsSpanFinder', () => {
  const card = workItem(1, { iteration: 'P' });
  const spanOf = (items: WorkItem[], who: WorkItem = card) => itemsSpanFinder(modelOf(card), undefined, items)(who);

  it('gives the span of the planned items below an item with no sprint', () => {
    const items = [card, story(2, 'P'), story(3, 'P\\S3', { parent: 2 }), story(4, 'P\\S2')];
    expect(spanOf(items)).toMatchObject({ first: { name: 'S2' }, last: { name: 'S3' } });
    expect(spanOf(items, items[1] as WorkItem)).toMatchObject({ first: { name: 'S3' }, last: { name: 'S3' } });
  });

  it('gives nothing for an own sprint, nothing planned below, or no items below', () => {
    const own = workItem(1, { iteration: 'P\\S1' });
    expect(spanOf([own, story(2, 'P\\S3')], own)).toBeNull();
    expect(spanOf([card, story(2, 'P')])).toBeNull();
    expect(spanOf([card])).toBeNull();
  });
});
