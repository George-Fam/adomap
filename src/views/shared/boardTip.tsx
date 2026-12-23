import { makeStyles, mergeClasses, tokens, Tooltip } from '@fluentui/react-components';
import { useEffect, useRef, useState, type RefObject } from 'react';
import type { Profile } from '../../api/generated/Profile';
import { mainFacts, type CardFacts, type Fact, type FactLine, type FactList, type FactRow } from './cardFacts';
import { trackTips, type TipTracker } from './tipTracker';
import { StateBadge } from './ui';

export type TipOf = (target: HTMLElement) => CardFacts | FactList | null;

const MAX_ROWS = 5;
const POINTER_INSET = 120;

const useStyles = makeStyles({
  // Let pointer events through so the tooltip never blocks the card under it.
  box: { maxWidth: 'min(360px, calc(100vw - 16px))', pointerEvents: 'none' },
  title: { fontWeight: tokens.fontWeightSemibold },
  quiet: { color: tokens.colorNeutralForeground3 },
  main: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', columnGap: '6px', marginTop: '2px' },
  line: { marginTop: '2px' },
  list: { marginTop: '4px' },
  row: { display: 'flex', columnGap: '4px', whiteSpace: 'nowrap' },
  lead: { flex: '0 0 auto', maxWidth: '40%', overflow: 'hidden', textOverflow: 'ellipsis' },
  cut: { flex: '0 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' },
  whole: { flex: '0 0 auto' },
  crit: { color: 'var(--crit)' },
  behind: { color: 'var(--behind)' },
});

interface Open {
  content: CardFacts | FactList;
  rect: DOMRect;
}

function Line({ line }: { line: FactLine }) {
  const s = useStyles();
  const cls = (f: Fact): string | undefined => (f.tone ? s[f.tone] : undefined);
  return (
    <div className={mergeClasses(s.quiet, s.line)}>
      {line.map((f, i) => (
        <span key={i}>
          {i > 0 && ' · '}
          <span className={cls(f)}>{f.text}</span>
        </span>
      ))}
    </div>
  );
}

function Row({ row }: { row: FactRow }) {
  const s = useStyles();
  return (
    <div className={s.row}>
      <span className={s.lead}>{row.lead}</span>
      <span className={mergeClasses(s.title, s.whole)}>{`#${row.id}`}</span>
      <span className={s.cut}>{row.title}</span>
      {row.note && <span className={mergeClasses(s.quiet, s.whole)}>{`· ${row.note}`}</span>}
    </div>
  );
}

function List({ list }: { list: FactList }) {
  const s = useStyles();
  const more = list.rows.length - MAX_ROWS;
  return (
    <>
      <div className={mergeClasses(s.title, list.tone && s[list.tone])}>
        {list.tone ? `⚠ ${list.heading}` : list.heading}
      </div>
      {list.rows.slice(0, MAX_ROWS).map((r, i) => (
        <Row key={i} row={r} />
      ))}
      {more > 0 && <div className={s.quiet}>{`and ${more} more`}</div>}
    </>
  );
}

function Content({ content, profile }: { content: CardFacts | FactList; profile: Profile }) {
  const s = useStyles();
  if (!('item' in content)) return <List list={content} />;
  return (
    <>
      <div>
        <span className={s.title}>{content.item.title}</span> <span className={s.quiet}>{`#${content.item.id}`}</span>
      </div>
      <div className={s.main}>
        <StateBadge item={content.item} profile={profile} inTip />
        <span>{mainFacts(content).join(' · ')}</span>
      </div>
      {content.lines.map((l, i) => (
        <Line key={i} line={l} />
      ))}
      {content.conflicts && (
        <div className={s.list}>
          <List list={content.conflicts} />
        </div>
      )}
    </>
  );
}

// Long bars can start outside the window or far from the pointer, so anchor at the visible
// part, within POINTER_INSET of the pointer.
function anchor(target: HTMLElement, board: HTMLElement, pointerX: number | null): DOMRect {
  const t = target.getBoundingClientRect();
  const b = board.getBoundingClientRect();
  const left = Math.max(t.left, b.left, pointerX === null ? 0 : pointerX - POINTER_INSET);
  return new DOMRect(left, t.top, Math.max(0, Math.min(t.right, b.right) - left), t.height);
}

// One tooltip for the whole board, following the hovered card. A Fluent Tooltip per card would
// cost a component, listeners and hooks for each of thousands of cards; targets mark themselves
// with data-tip, and their facts are computed only when shown.
export function BoardTip({
  board,
  profile,
  tipOf,
}: {
  board: RefObject<HTMLElement | null>;
  profile: Profile;
  tipOf: TipOf;
}) {
  const [open, setOpen] = useState<Open | null>(null);
  const tracker = useRef<TipTracker | null>(null);
  const s = useStyles();
  useEffect(() => {
    const el = board.current;
    if (!el) return;
    const t = trackTips(el, document, window, {
      tipTarget: (at) => (at instanceof Element ? at.closest<HTMLElement>('[data-tip]') : null),
      show: (target, pointerX) => {
        const content = target.isConnected ? tipOf(target) : null;
        if (content) setOpen({ content, rect: anchor(target, el, pointerX) });
        return content !== null;
      },
      hide: () => setOpen(null),
    });
    tracker.current = t;
    return () => {
      t.stop();
      tracker.current = null;
    };
  }, [board, tipOf]);
  useEffect(() => tracker.current?.check());
  if (!open) return null;
  return (
    <Tooltip
      visible
      relationship="inaccessible"
      positioning={{
        target: { getBoundingClientRect: () => open.rect },
        position: 'below',
        align: 'start',
        offset: 6,
        overflowBoundaryPadding: 8,
      }}
      onVisibleChange={(_, d) => !d.visible && tracker.current?.close()}
      content={{
        className: s.box,
        // The card's aria-label already gives the same facts; hide this copy so screen
        // readers hear them once.
        'aria-hidden': true,
        children: <Content content={open.content} profile={profile} />,
      }}
    />
  );
}
