import { Caption1, Link } from '@fluentui/react-components';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { LoadedMark } from '../../api/client';
import type { ViewActions, ViewContext } from '../contract';
import { notify } from '../shared/toast';
import { pause, useAfterPaint } from './afterPaint';
import { moreItems, type Line } from './changeLines';
import { forecastText, type ForecastText } from './forecastLines';
import { ForecastPart } from './forecastPart';
import { Panel } from './panel';
import { newMark, readingOf, sinceText, spokenText, type MarkPlace, type Reading } from './reading';

const SHOWN = 5;

function ChangeLine({ line, ctx, select }: { line: Line; ctx: ViewContext; select: ViewActions['select'] }) {
  const [all, setAll] = useState(false);
  const row = useRef<HTMLLIElement>(null);
  // The button that had the focus is gone then.
  useEffect(() => {
    if (all) row.current?.querySelector<HTMLElement>('[data-first-new]')?.focus();
  }, [all]);
  // One more is shown directly instead of "and 1 more".
  const items = all || line.items.length <= SHOWN + 1 ? line.items : line.items.slice(0, SHOWN);
  const only = line.items.length === 1 ? ctx.byId.get(items[0]?.id ?? 0)?.title : undefined;
  return (
    <li ref={row} data-change={line.key}>
      <b>{line.count}</b> {line.text}{' '}
      <span className="ov-muted">
        {items.map(({ id, detail }, i) => {
          const title = ctx.byId.get(id)?.title;
          const name = `#${id} ${title ?? ''}`.trim();
          const firstNew = i === SHOWN ? true : undefined;
          return (
            <span key={id}>
              {i > 0 && ', '}
              {title === undefined ? (
                <span data-first-new={firstNew} tabIndex={firstNew && -1}>{`#${id}`}</span>
              ) : (
                <Link as="button" data-first-new={firstNew} title={name} aria-label={name} onClick={() => select(id)}>
                  {`#${id}`}
                </Link>
              )}
              {only && ` ${only}`}
              {detail && ` ${detail}`}
            </span>
          );
        })}
        {items.length < line.items.length && (
          <>
            {' '}
            <Link as="button" onClick={() => setAll(true)}>
              {moreItems(line.items.length - items.length)}
            </Link>
          </>
        )}
      </span>
    </li>
  );
}

interface Key {
  subject: string;
  ctx: ViewContext;
  place: MarkPlace;
  loaded: LoadedMark | null;
}

interface Result {
  reading: Reading;
  // Undefined while the forecast runs, null when it failed.
  forecast?: ForecastText | null;
}

async function compute({ ctx, place, loaded }: Key, first: (part: Result | null) => void): Promise<Result | null> {
  if (!loaded) return null;
  const reading = readingOf(ctx, place.overlay, loaded);
  if (reading.kind !== 'changes') return { reading, forecast: null };
  first({ reading });
  await pause();
  return { reading, forecast: await forecastText(ctx, reading.mark, pause).catch(() => null) };
}

export function ChangesPanel({
  subject,
  ctx,
  place,
  select,
}: {
  subject: string;
  ctx: ViewContext;
  place: MarkPlace;
  select: ViewActions['select'];
}) {
  const { store, projectId, team } = place;
  const [got, setGot] = useState<{ projectId: string; team: string; mark: LoadedMark } | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let dead = false;
    void store.load(projectId, team).then((mark) => !dead && setGot({ projectId, team, mark }));
    return () => {
      dead = true;
    };
  }, [store, projectId, team]);
  // The copy of another project or team never stands in while this one is read.
  const loaded = got?.projectId === projectId && got.team === team ? got.mark : null;
  const key = useMemo<Key>(() => ({ subject, ctx, place, loaded }), [subject, ctx, place, loaded]);
  // Everything below is drawn from `shown`, never from newer props: list, date and titles are of the same data.
  const shown = useAfterPaint(key, compute);
  const reading = shown?.value?.reading;
  // Opening the page is not news, so the first result is not read aloud.
  const [said, setSaid] = useState<{ reading: Reading | null; n: number }>({ reading: null, n: 0 });
  if (reading && reading !== said.reading) setSaid({ reading, n: said.n + 1 });
  // A screen reader stays silent when the text is the same as before, so every other one ends in a space.
  const spoken = reading && said.n > 1 ? spokenText(reading, new Date()) + (said.n % 2 ? '\u00a0' : '') : '';

  async function markAsRead(): Promise<void> {
    if (!shown) return;
    setSaving(true);
    // What the person sees is read, also when newer data has come and is still being compared.
    const mark = newMark(shown.key.ctx, shown.key.place.overlay, new Date());
    const ok = await store.save(projectId, team, mark);
    setSaving(false);
    if (ok) setGot({ projectId, team, mark: { canKeep: true, mark } });
    else notify('Could not save this reading. The list stays as it is.', 'error');
  }

  return (
    <>
      <p className="sr-only" role="status">
        {spoken}
      </p>
      <Panel
        id="changes"
        title="What changed"
        note={reading?.kind === 'changes' ? sinceText(reading.mark.read_at, new Date()) : undefined}
        busy={!reading}
        action={
          loaded?.canKeep === false
            ? null
            : { label: 'Mark as read', disabled: saving || !reading, run: () => void markAsRead() }
        }
      >
        {!reading && <p className="ov-muted">Comparing with your last reading…</p>}
        {reading?.kind === 'message' && <p className="ov-muted">{reading.text}</p>}
        {shown && reading?.kind === 'changes' && (
          <>
            <Caption1 as="h3" className="ov-panel-sub">
              Items
            </Caption1>
            {reading.lines.length > 0 ? (
              <ul className="ov-changes">
                {reading.lines.map((line) => (
                  <ChangeLine key={line.key} line={line} ctx={shown.key.ctx} select={select} />
                ))}
              </ul>
            ) : (
              <p className="ov-muted">No item changed.</p>
            )}
            {reading.notAssessed && <Caption1 className="ov-muted">{reading.notAssessed}</Caption1>}
            <ForecastPart text={shown.value?.forecast} />
          </>
        )}
      </Panel>
    </>
  );
}
