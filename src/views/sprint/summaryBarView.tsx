import type { CSSProperties } from 'react';
import type { Summary } from '../../domain/sprintReview';
import { pointsAmount, pointsWord } from '../../domain/pace/stats';
import { unitWords } from '../../domain/pace/unit';
import { summaryBarModel, type BucketEntry } from './summaryBar';

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

export function SummaryBar({ summary, usePoints, why }: { summary: Summary; usePoints: boolean; why?: string }) {
  const m = summaryBarModel(summary, usePoints);
  const count = unitWords('count').amount;
  const unit = usePoints ? pointsWord(m.total) : m.total === 1 ? 'item' : 'items';
  const amount = (e: BucketEntry): string =>
    usePoints ? `${pointsAmount(e.value)}, ${count(e.count)}` : count(e.count);
  return (
    <section className="sprint-sum" aria-label="Sprint summary">
      <div className="sprint-sum-head">
        <span className="sprint-sum-total">{fmt(m.total)}</span>
        <span className="sprint-sum-unit" title={why}>{`${unit} committed`}</span>
        {usePoints && <span className="sprint-sum-sub">{`· ${count(m.items)}`}</span>}
        {m.chips.length > 0 && (
          <span className="sprint-sum-chips">
            {m.chips.map((c) => (
              <span key={c.bucket} className="chip sprint-sum-chip" data-bucket={c.bucket}>
                <i className="sprint-sum-sq" aria-hidden="true" />
                {`${c.label} `}
                <b>{usePoints ? pointsAmount(c.value) : fmt(c.count)}</b>
                {usePoints ? ` (${count(c.count)})` : ''}
              </span>
            ))}
          </span>
        )}
      </div>
      <div
        className="sprint-bar sprint-sum-bar"
        role="img"
        aria-label={
          m.total > 0
            ? `Committed by status: ${m.segments.map((g) => `${g.label} ${amount(g)}`).join('; ')}`
            : 'Nothing committed'
        }
      >
        {m.segments.map((g) => (
          <span
            key={g.bucket}
            className={`sprint-seg sprint-seg-${g.bucket}`}
            style={{ '--w': `${g.percent}%` } as CSSProperties}
            title={`${g.label}: ${amount(g)}`}
          />
        ))}
      </div>
      <ul className="sprint-sum-legend" aria-label="By status">
        {m.legend.map((e) => (
          <li
            key={e.bucket}
            className={`sprint-sum-key${e.zero ? ' zero' : ''}`}
            data-bucket={e.bucket}
            title={amount(e)}
          >
            <i className="sprint-sum-sq" aria-hidden="true" />
            <b>{fmt(e.value)}</b>
            {` ${e.label.toLowerCase()}`}
            {usePoints && <span className="sprint-sum-n">{`(${count(e.count)})`}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}
