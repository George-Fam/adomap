import { plural } from '../shared/format';
import { factLines, sentence, type CardFacts, type Fact, type FactList, type FactRow } from '../shared/cardFacts';
import type { Conflict, ConflictKind } from '../../domain/roadmapConflicts';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { TargetText } from '../shared/dueText';
import type { Lane, LaneCard, LaneLink } from './lanes';
import type { RoadmapCard } from './model';

export const laneName = (l: Lane): string => (l.other ? 'Other' : l.team);

export const NOT_IN_TEAM = 'Not in a selected team';

export const CONFLICT_NOTE: Record<ConflictKind, string> = {
  unplanned: 'no sprint yet',
  same: "starts in the predecessor's last sprint",
  before: 'starts before the predecessor ends',
};

export const KIND_LABEL: Record<ConflictKind, string> = {
  unplanned: 'No sprint yet',
  same: 'Same sprint',
  before: 'Too early',
};

// `days`: from the start of the waiting card to the end of the other one; null when a date is missing.
export function conflictReason({ pred, kind }: Conflict, days: number | null): string {
  if (kind === 'unplanned') return `${KIND_LABEL[kind]}: #${pred} has no sprint`;
  return `${KIND_LABEL[kind]}: starts ${days ? `${plural(days, 'day')} ` : ''}before #${pred} ends`;
}

const note = (kind: ConflictKind): string => KIND_LABEL[kind].toLowerCase();

const conflictFact = (kinds: ReadonlyArray<ConflictKind | null>): Fact => ({
  text: plural(kinds.length, 'planning conflict'),
  tone: kinds.every((k) => k === 'unplanned') ? 'behind' : 'crit',
});

function workFacts(d: RoadmapCard): Array<Fact | null> {
  return [
    d.blocked > 0 ? { text: `${d.blocked} blocked`, tone: 'crit' } : null,
    d.openDeps > 0 ? { text: plural(d.openDeps, 'open external dependency', 'open external dependencies') } : null,
  ];
}

function unplannedFact(d: RoadmapCard): Fact | null {
  return d.openUnplanned > 0 ? { text: `${plural(d.openUnplanned, 'open item')} without an iteration` } : null;
}

const targetFact = (t: TargetText | null): Fact | null =>
  t && { text: `Target: ${t.text}. ${t.source}`, ...(t.late ? { tone: 'behind' as const } : {}) };

export function boardFacts(
  item: WorkItem,
  d: RoadmapCard,
  conflicts: readonly Conflict[],
  titleOf: (id: number) => string,
  target: TargetText | null = null,
): CardFacts {
  const row = (lead: string, id: number, kind: ConflictKind): FactRow => ({
    lead,
    id,
    title: titleOf(id),
    note: note(kind),
  });
  const { text, tone } = conflictFact(conflicts.map((c) => c.kind));
  return {
    item,
    pct: d.pct,
    lines: factLines([[targetFact(target)], [...workFacts(d), unplannedFact(d)]]),
    conflicts:
      conflicts.length === 0
        ? undefined
        : {
            heading: text,
            tone,
            rows: [
              ...conflicts.filter((c) => c.succ === item.id).map((c) => row('Waits on', c.pred, c.kind)),
              ...conflicts.filter((c) => c.pred === item.id).map((c) => row('Holds up', c.succ, c.kind)),
            ],
          },
  };
}

export function laneFacts(
  c: LaneCard,
  waits: readonly LaneLink[],
  holds: readonly LaneLink[],
  target: TargetText | null = null,
): CardFacts {
  const clashes = [...waits, ...holds].filter((l) => l.conflict !== null);
  return {
    item: c.card,
    pct: c.d.pct,
    lines: factLines([
      [{ text: c.lane.other ? NOT_IN_TEAM : c.lane.team }, ...workFacts(c.d)],
      [targetFact(target)],
      sentence([
        waits.length > 0 && { text: `waits on ${waits.length}` },
        holds.length > 0 && { text: `holds up ${holds.length}` },
        clashes.length > 0 && conflictFact(clashes.map((l) => l.conflict)),
      ]),
      [unplannedFact(c.d) ?? (c.from === null && { text: 'Unplanned' })],
    ]),
  };
}

export function linkFacts(links: readonly LaneLink[], word: 'needs' | 'blocks'): FactList {
  return {
    heading: word === 'needs' ? 'Waits on' : 'Holds up',
    rows: links.map((l) => {
      const { lane, card } = word === 'needs' ? l.pred : l.succ;
      return { lead: laneName(lane), id: card.id, title: card.title, note: l.conflict && note(l.conflict) };
    }),
  };
}
