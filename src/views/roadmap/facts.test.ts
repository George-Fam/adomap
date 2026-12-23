import { describe, expect, it } from 'vitest';
import type { ConflictKind } from '../../domain/roadmapConflicts';
import { workItem } from '../../testing/workItem';
import type { FactLine } from '../shared/cardFacts';
import { boardFacts, laneFacts, linkFacts } from './facts';
import type { Lane, LaneCard, LaneLink } from './lanes';
import type { RoadmapCard } from './model';

const data = (over: Partial<RoadmapCard> = {}) =>
  ({ pct: 0.5, blocked: 0, openDeps: 0, openUnplanned: 0, ...over }) as RoadmapCard;
const lane = (team: string, other = false) => ({ team, other }) as Lane;
const laneCard = (id: number, team: string, over: Partial<LaneCard> = {}) =>
  ({
    card: workItem(id, { title: `Card ${id}` }),
    d: data(),
    lane: lane(team),
    from: 0,
    to: 1,
    ...over,
  }) as LaneCard;
const link = (pred: LaneCard, succ: LaneCard, conflict: ConflictKind | null = null) =>
  ({ pred, succ, open: true, conflict, clash: conflict !== null }) as LaneLink;
const read = (lines: readonly FactLine[]) =>
  lines.map((l) => l.map((f) => (f.tone ? `${f.text} [${f.tone}]` : f.text)).join(' | '));

describe('boardFacts', () => {
  const titleOf = (id: number) => `Card ${id}`;

  it('has nothing further for a card with nothing to add', () => {
    const f = boardFacts(workItem(1), data(), [], titleOf);
    expect(f.lines).toEqual([]);
    expect(f.conflicts).toBeUndefined();
  });

  it('puts what is blocked, waiting and unplanned on one line', () => {
    const f = boardFacts(workItem(1), data({ blocked: 3, openDeps: 1, openUnplanned: 2 }), [], titleOf);
    expect(f.pct).toBe(0.5);
    expect(read(f.lines)).toEqual([
      '3 blocked [crit] | 1 open external dependency | 2 open items without an iteration',
    ]);
  });

  it('names the other card of each conflict, first what the card waits on', () => {
    const f = boardFacts(
      workItem(1),
      data(),
      [
        { pred: 1, succ: 2, kind: 'same' },
        { pred: 3, succ: 1, kind: 'before' },
        { pred: 4, succ: 1, kind: 'unplanned' },
      ],
      titleOf,
    );
    expect(f.conflicts).toEqual({
      heading: '3 planning conflicts',
      tone: 'crit',
      rows: [
        { lead: 'Waits on', id: 3, title: 'Card 3', note: 'too early' },
        { lead: 'Waits on', id: 4, title: 'Card 4', note: 'no sprint yet' },
        { lead: 'Holds up', id: 2, title: 'Card 2', note: 'same sprint' },
      ],
    });
  });

  it('uses the softer tone when every conflict is only a missing sprint', () => {
    const f = boardFacts(workItem(1), data(), [{ pred: 4, succ: 1, kind: 'unplanned' }], titleOf);
    expect(f.conflicts).toMatchObject({ heading: '1 planning conflict', tone: 'behind' });
  });
});

describe('laneFacts', () => {
  const a = laneCard(1, 'Team A', { d: data({ blocked: 1 }) });
  const b = laneCard(2, 'Team B');
  it('starts with the team, then the links between lanes', () => {
    expect(read(laneFacts(b, [], []).lines)).toEqual(['Team B']);
    expect(read(laneFacts(a, [link(b, a, 'before')], [link(a, b), link(a, b)]).lines)).toEqual([
      'Team A | 1 blocked [crit]',
      'Waits on 1 | holds up 2 | 1 planning conflict [crit]',
    ]);
  });

  it('says when a card has no team or no sprint', () => {
    const c = laneCard(3, '', { lane: lane('', true), from: null, to: null });
    expect(read(laneFacts(c, [], []).lines)).toEqual(['Not in a selected team', 'Unplanned']);
    const open = { ...c, d: data({ openUnplanned: 1 }) };
    expect(read(laneFacts(open, [], []).lines)).toEqual(['Not in a selected team', '1 open item without an iteration']);
  });

  it('names the card at the other end of each link', () => {
    expect(linkFacts([link(b, a, 'unplanned')], 'needs')).toEqual({
      heading: 'Waits on',
      rows: [{ lead: 'Team B', id: 2, title: 'Card 2', note: 'no sprint yet' }],
    });
    expect(linkFacts([link(a, b)], 'blocks').rows[0]?.note).toBeNull();
  });
});
