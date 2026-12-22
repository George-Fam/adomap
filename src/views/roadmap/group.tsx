import type { ViewActions } from '../contract';
import { plural } from '../shared/format';
import type { RoadmapCard } from './model';

export function groupProgress(cards: readonly RoadmapCard[]): string {
  const sum = (of: (c: RoadmapCard) => number): number => cards.reduce((n, c) => n + of(c), 0);
  const points = sum((c) => c.points);
  const count = sum((c) => c.count);
  const pct = points > 0 ? sum((c) => c.donePoints) / points : count > 0 ? sum((c) => c.done) / count : 0;
  return `${plural(cards.length, 'card')} · ${Math.round(pct * 100)}%`;
}

export function GroupHead({
  item,
  progress,
  actions,
}: {
  item: { id: number; title: string } | null;
  progress: string;
  actions: ViewActions;
}) {
  return (
    <>
      <div className="rm-groupband" />
      <div className="rm-groupin">
        {item ? (
          <button
            type="button"
            className="rm-title"
            title={`${item.title} #${item.id}`}
            onClick={() => actions.select(item.id)}
          >
            {item.title}
          </button>
        ) : (
          <span className="rm-title">Ungrouped</span>
        )}
        {item && <span className="rm-id">{`#${item.id}`}</span>}
        <span className="rm-groupprogress">{progress}</span>
      </div>
    </>
  );
}
