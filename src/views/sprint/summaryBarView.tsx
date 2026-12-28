import type { CSSProperties, ReactNode } from 'react';
import type { Amount, Summary } from '../../domain/sprintReview';
import { pointsAmount, pointsWord } from '../../domain/pace/stats';
import { unitWords } from '../../domain/pace/unit';
import { summaryBarModel, type BucketEntry } from './summaryBar';

function fmt(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

// `answer`: on the Sprint tab the head says how much is done, and more lines follow the legend.
export function SummaryBar(props: { summary: Summary; usePoints: boolean; why?: string; answer?: ReactNode }) {
  const { summary, usePoints, why, answer } = props;
  const m = summaryBarModel(summary, usePoints);
  const count = unitWords('count').amount;
  const unit = usePoints ? pointsWord(m.total) : m.total === 1 ? 'item' : 'items';
  const done = { count: summary.done.count + summary.late.count, points: summary.done.points + summary.late.points };
  const of = (a: Amount): number => (usePoints ? a.points : a.count);
  const amount = (e: BucketEntry): string =>
    usePoints ? `${pointsAmount(e.value)}, ${count(e.count)}` : count(e.count);
  return (
    <section className="sprint-sum" aria-label="Sprint summary">
      <div className="sprint-sum-head">
        <span className="sprint-sum-total">{fmt(answer ? of(done) : m.total)}</span>
        <span className="sprint-sum-unit" title={why}>
          {answer ? `of ${fmt(m.total)} ${unit} done` : `${unit} committed`}
        </span>
        {usePoints && (
          <span className="sprint-sum-sub">
            {answer ? `(${done.count} of ${count(m.items)})` : `· ${count(m.items)}`}
          </span>
        )}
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
      {answer}
    </section>
  );
}
