import { Tooltip } from '@fluentui/react-components';
import { useEffect, useState } from 'react';
import { plural } from '../shared/format';

/** "just now", "5 min ago", "2 h ago", "3 days ago": how long ago `at` was, at `now` (ms). */
function ago(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${plural(days, 'day')} ago`;
}

/**
 * The header's "Fetched 2 min ago" (#138), the exact date and time in its tooltip. `fetchedAt`: the
 * fetch time, in seconds since the epoch; null: none yet. `cached`: the data is a cached snapshot,
 * marked "(cached)" after the time. Its own timer keeps the text current every minute; nothing
 * else redraws.
 */
export function Fetched({ fetchedAt, cached }: { fetchedAt: number | null; cached: boolean }) {
  const at = fetchedAt ? fetchedAt * 1000 : null;
  /** The time the text is drawn for, moved on by the timer. */
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    // Now for this fetch time, then next when the text changes: on the minute since the fetch.
    const tick = (): void => {
      setNow(Date.now());
      timer = setTimeout(tick, 60_000 - ((((Date.now() - at) % 60_000) + 60_000) % 60_000));
    };
    let timer = setTimeout(tick, 0);
    return () => clearTimeout(timer);
  }, [at]);
  if (at === null) return <span className="muted fetched" />;
  // A tab stop: the full date is in its tooltip, which the keyboard reaches through the focus.
  return (
    <Tooltip content={`Fetched ${new Date(at).toLocaleString()}`} relationship="description">
      <span
        className="muted fetched"
        tabIndex={0}
      >{`Fetched ${ago(at, Math.max(now, at))}${cached ? ' (cached)' : ''}`}</span>
    </Tooltip>
  );
}
