import { Tooltip } from '@fluentui/react-components';
import { useEffect, useState } from 'react';
import { exactText } from '../../domain/dates';
import { plural } from '../shared/format';

function ago(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${plural(days, 'day')} ago`;
}

export function Fetched({ fetchedAt, cached }: { fetchedAt: number | null; cached: boolean }) {
  const at = fetchedAt ? fetchedAt * 1000 : null;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (at === null) return;
    // Align next tick to the minute boundary since the fetch.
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
    <Tooltip content={`Fetched ${exactText(new Date(at))}`} relationship="description">
      <span
        className="muted fetched"
        tabIndex={0}
      >{`Fetched ${ago(at, Math.max(now, at))}${cached ? ' (cached)' : ''}`}</span>
    </Tooltip>
  );
}
