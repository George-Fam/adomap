import { describe, expect, it, vi } from 'vitest';
import type { WorkItem } from '../api/generated/WorkItem';
import { workItem } from '../testing/workItem';
import { itemsSpanFinder, placeByItems, withSpanColumns } from './cardSpan';
import { mapColumns, withoutIdleColumns, type MapModel } from './mapModel';
import { defaultTeamAxis } from './teamAxis';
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
const columnOf = (m: MapModel, id: number): string | undefined =>
  m.columns[m.groups[0]?.cells.findIndex((c) => c.some((w) => w.id === id)) ?? -1]?.name;

describe('placeByItems', () => {
  const card = workItem(1, { iteration: 'P' });

  it('places a card without a sprint in the first column of its descendants, which stays', () => {
    const model = modelOf(card);
    const items = [card, story(2, 'P'), story(3, 'P\\S3', { parent: 2 }), story(4, 'P\\S2')];
    const { model: placed, fromItems } = placeByItems(model, childrenIndex(items));
    const shown = withoutIdleColumns(placed);
    expect(shown.columns.map((c) => c.name)).toEqual(['S2', 'Unplanned']);
    expect(columnOf(shown, 1)).toBe('S2');
    expect(fromItems.get(1)).toMatchObject({ first: { name: 'S2' }, last: { name: 'S3' } });
    expect(columnOf(model, 1)).toBe('Unplanned');
  });

  it('keeps a card in its own sprint', () => {
    const own = workItem(1, { iteration: 'P\\S3' });
    const { model, fromItems } = placeByItems(modelOf(own), childrenIndex([own, story(2, 'P\\S1')]));
    expect(columnOf(model, 1)).toBe('S3');
    expect(fromItems.size).toBe(0);
  });

  it('leaves a card with nothing planned in Unplanned', () => {
    const { model, fromItems } = placeByItems(modelOf(card), childrenIndex([card, story(2, 'P')]));
    expect(columnOf(model, 1)).toBe('Unplanned');
    expect(fromItems.size).toBe(0);
  });

  it('ignores removed descendants', () => {
    const removed = story(2, 'P\\S1', { state_category: 'removed' });
    const only = placeByItems(modelOf(card), childrenIndex([card, removed]));
    expect(columnOf(only.model, 1)).toBe('Unplanned');
    const both = placeByItems(modelOf(card), childrenIndex([card, removed, story(3, 'P\\S2')]));
    expect(columnOf(both.model, 1)).toBe('S2');
  });

  it("places by another team's sprint dates on the default team's axis", () => {
    const own = [
      sprint('S1', '2026-01-01T00:00:00Z', '2026-01-14T00:00:00Z'),
      sprint('S2', '2026-01-15T00:00:00Z', '2026-01-28T00:00:00Z'),
      sprint('S3', '2026-01-29T00:00:00Z', '2026-02-11T00:00:00Z'),
    ];
    const other = [sprint('Platform 1', '2026-01-20T00:00:00Z', '2026-02-02T00:00:00Z')];
    const axis = defaultTeamAxis(modelOf(card, mapColumns([...own, ...other])), {
      fallback: 'A',
      teams: [
        { team: 'A', iterations: own },
        { team: 'B', iterations: other },
      ],
      owner: new Map(),
    });
    if (!axis) throw new Error('no axis');
    const items = [card, story(2, 'P\\Platform 1')];
    const placed = placeByItems(axis.model, childrenIndex(items), axis.placeOn(axis.model.columns));
    expect(columnOf(placed.model, 1)).toBe('S2');
    expect(placed.fromItems.get(1)).toMatchObject({ first: { name: 'S2' }, last: { name: 'S3' } });
  });
});

describe('withSpanColumns', () => {
  it('keeps an undated sprint only the items below a card use, and drops one nothing uses', () => {
    const card = workItem(1, { iteration: 'P' });
    const dated = sprint('S1', '2026-01-01T00:00:00Z', '2026-01-14T00:00:00Z');
    const model = modelOf(card, mapColumns([dated, sprint('Idle'), sprint('Later')]));
    const kids = childrenIndex([card, story(2, 'P\\Later')]);
    const shown = withSpanColumns(model, kids);
    expect(shown.columns.map((c) => c.name)).toEqual(['S1', 'Later', 'Unplanned']);
    expect(withSpanColumns(placeByItems(model, kids).model, kids).columns).toEqual(shown.columns);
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
