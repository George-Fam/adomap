import { Button, Caption1 } from '@fluentui/react-components';
import { ChevronRightRegular } from '@fluentui/react-icons';
import { useLayoutEffect, useRef, useState } from 'react';
import { formatNumber, formatTotal, isShortened } from '../../domain/pace/stats';
import { plural } from '../shared/format';
import type { ChainFacts, ChainFocus, HiddenLinks } from './focus';

const STEP = 20;

export function chainFacts(f: ChainFacts): string {
  return [plural(f.cards, 'card'), f.points > 0 && `${formatTotal(f.points)} pt`, plural(f.waves, 'wave')]
    .filter(Boolean)
    .join(' · ');
}

export const exactPoints = (f: ChainFacts): string => (isShortened(f.points) ? ` · ${formatNumber(f.points)} pt` : '');

export function hiddenCounts({ cards, links }: { cards: number; links: number }): string {
  return [cards > 0 && plural(cards, 'card'), links > 0 && plural(links, 'link')].filter(Boolean).join(' and ');
}

function linkFacts({ links, toChain }: { links: number; toChain: number }): string {
  return plural(links, 'link') + (toChain > 0 ? ` · ${plural(toChain, 'link')} to this chain` : '');
}

export function hiddenText(h: HiddenLinks): string {
  const why = [
    h.done > 0 && `${h.done} done`,
    h.filtered > 0 && `${h.filtered} by search or filters`,
    h.folded > 0 && `${h.folded} in folded groups`,
  ].filter(Boolean);
  return `${plural(h.done + h.filtered + h.folded, 'hidden link')}: ${why.join(', ')}`;
}

export function Folded({
  focus,
  open,
  onFocus,
  onLeave,
  toChain,
}: {
  focus: ChainFocus;
  open: boolean;
  onFocus: (id: number) => void;
  onLeave: () => void;
  // Leaving goes back to the chain that was in focus before, not to the whole board.
  toChain: boolean;
}) {
  const [limit, setLimit] = useState(STEP);
  const list = useRef<HTMLUListElement>(null);
  const firstNew = useRef<number | null>(null);
  // Show next moves down or disappears once used, so the first new line takes the keyboard focus.
  useLayoutEffect(() => {
    const at = firstNew.current;
    firstNew.current = null;
    if (at !== null) list.current?.children[at]?.querySelector('button')?.focus();
  }, [limit]);
  const { folds, loose, filtered } = focus;
  const rest = folds.slice(limit);
  const sum = (of: 'cards' | 'links' | 'toChain'): number => rest.reduce((n, f) => n + f[of], 0);
  const cards = folds.reduce((n, f) => n + f.cards, loose.cards);
  const which = open ? 'open links' : 'links';
  return (
    <section className="wv-folded" aria-label="Folded groups outside this chain">
      <div className="wv-folded-head">
        <Caption1>{`${plural(cards, 'card')} folded below this chain`}</Caption1>
        <Button size="small" onClick={onLeave}>
          {toChain ? 'Back to the chain before (Escape)' : 'Back to board (Escape)'}
        </Button>
      </div>
      <ul ref={list}>
        {folds.slice(0, limit).map((f) => (
          <li key={f.start.id}>
            <Button
              className="wv-fold"
              appearance="subtle"
              size="small"
              icon={<ChevronRightRegular />}
              title={`${f.start.title} #${f.start.id}${exactPoints(f)}`}
              onClick={() => onFocus(f.start.id)}
            >
              <span className="wv-fold-title">{f.start.title}</span>
              <span className="wv-fold-facts">{`${chainFacts(f)} · ${linkFacts(f)}`}</span>
              <span className="wv-fold-go">Focus</span>
            </Button>
          </li>
        ))}
        {rest.length > 0 && (
          <li className="wv-fold-rest">
            <span>
              {`${rest.length} more to list · ${plural(sum('cards'), 'card')} · ${linkFacts({ links: sum('links'), toChain: sum('toChain') })}`}
            </span>
            <Button
              size="small"
              onClick={() => {
                firstNew.current = limit;
                setLimit(limit + STEP);
              }}
            >
              {`Show next ${Math.min(STEP, rest.length)}`}
            </Button>
          </li>
        )}
        {loose.cards > 0 && (
          <li className="wv-fold-rest">
            {`${plural(loose.cards, 'card')} with no ${which}` +
              (loose.toChain > 0 ? ` · ${plural(loose.toChain, 'link')} to this chain` : '')}
          </li>
        )}
        {filtered.cards + filtered.links > 0 && (
          <li className="wv-fold-rest">{`${hiddenCounts(filtered)} hidden outside this chain`}</li>
        )}
      </ul>
    </section>
  );
}
