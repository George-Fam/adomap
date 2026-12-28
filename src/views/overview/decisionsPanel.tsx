import { Caption1, Link } from '@fluentui/react-components';
import { useMemo } from 'react';
import type { ViewActions, ViewContext } from '../contract';
import { useToday, type Snoozes } from '../attention/snooze';
import { plural } from '../shared/format';
import { useAfterPaint } from './afterPaint';
import { decisions, whyText } from './decisions';
import { Panel } from './panel';

interface Key {
  subject: string;
  ctx: ViewContext;
  snoozes: Snoozes;
  now: string;
}

const compute = async ({ ctx, snoozes, now }: Key) => decisions(ctx, snoozes, now);

export function DecisionsPanel(props: {
  subject: string;
  ctx: ViewContext;
  snoozes: Snoozes;
  select: ViewActions['select'];
  openAttention: () => void;
}) {
  const { subject, ctx, snoozes } = props;
  const now = useToday();
  const key = useMemo<Key>(() => ({ subject, ctx, snoozes, now }), [subject, ctx, snoozes, now]);
  const d = useAfterPaint(key, compute)?.value;
  const some = d !== undefined && d.rows.length > 0;
  return (
    <Panel
      id="decisions"
      title="Needs attention"
      note={some ? (d.total > d.rows.length ? `top ${d.rows.length} of ${d.total}` : String(d.total)) : undefined}
      busy={!d}
      action={{ label: 'See all', ariaLabel: 'See all in Attention', run: props.openAttention }}
    >
      {!d && <p className="ov-muted">Checking the items…</p>}
      {some && (
        <ol className="ov-decisions">
          {d.rows.map((r) => (
            <li key={r.item.id}>
              <span className="ov-muted">{`#${r.item.id}`}</span>
              <span>
                <Link as="button" onClick={() => props.select(r.item.id)}>
                  {r.item.title}
                </Link>
                <Caption1 className="ov-why">{whyText(r)}</Caption1>
              </span>
              <span className="ov-muted">{r.item.assignee}</span>
            </li>
          ))}
        </ol>
      )}
      {d && !some && (
        <p className="ov-muted">
          {d.snoozed > 0
            ? `Nothing else needs attention: ${plural(d.snoozed, 'item is', 'items are')} snoozed.`
            : 'Nothing needs attention right now.'}
        </p>
      )}
      {d?.notChecked && <Caption1 className="ov-muted">{d.notChecked}</Caption1>}
    </Panel>
  );
}
