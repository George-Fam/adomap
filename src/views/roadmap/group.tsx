import { ChevronDownRegular, ChevronRightRegular } from '@fluentui/react-icons';
import type { WorkItem } from '../../api/generated/WorkItem';
import { sharePart, type Share } from '../../domain/pace/progress';
import type { GroupKey, ViewActions } from '../contract';
import { plural } from '../shared/format';
import { groupKey } from './fold';

export interface Progress {
  text: string;
  title: string | undefined;
}

const isWork = (c: WorkItem): boolean => c.state_category !== 'removed';

export function groupProgress(all: readonly WorkItem[], listed: readonly WorkItem[], share: Share): Progress {
  const cards = all.filter(isWork);
  const shown = listed.filter(isWork).length;
  const hidden = cards.length - shown;
  const percent = `${Math.round(sharePart(share) * 100)}%`;
  if (hidden <= 0) return { text: `${plural(cards.length, 'card')} · ${percent}`, title: undefined };
  return {
    text: `${shown} of ${plural(cards.length, 'card')} · ${percent}`,
    title: `${
      shown === 0
        ? cards.length === 1
          ? 'The 1 card is done and hidden.'
          : `All ${cards.length} cards are done and hidden.`
        : `Percentage covers all ${cards.length} cards, including ${hidden} hidden done ${hidden === 1 ? 'card' : 'cards'}.`
    } Check "Show done" to list ${hidden === 1 ? 'it' : 'them'}.`,
  };
}

export function GroupHead({
  item,
  progress,
  folded,
  onFold,
  actions,
}: {
  item: { id: number; title: string } | null;
  progress: Progress;
  folded: boolean;
  onFold: (key: GroupKey, head: HTMLElement) => void;
  actions: ViewActions;
}) {
  return (
    <>
      <div className="rm-groupband" />
      <div className="rm-groupin">
        <button
          type="button"
          className="rm-fold"
          aria-expanded={!folded}
          aria-label={`${item?.title ?? 'Ungrouped'} cards`}
          onClick={(e) => onFold(groupKey(item), e.currentTarget)}
        >
          {folded ? <ChevronRightRegular /> : <ChevronDownRegular />}
        </button>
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
        <span className="rm-groupprogress" title={progress.title}>
          {progress.text}
        </span>
      </div>
    </>
  );
}
