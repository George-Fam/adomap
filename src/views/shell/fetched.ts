import { h } from '../shared/dom';
import { plural } from '../shared/format';

/** "just now", "5 min ago", "2 h ago", "3 days ago": how long ago `at` was, at `now` (ms). */
export function ago(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return `${plural(days, 'day')} ago`;
}

export interface FetchedLabel {
  el: HTMLElement;
  /**
   * The fetch time, in seconds since the epoch; null: none yet. `cached`: the data is a cached
   * snapshot, marked "(cached)" after the time.
   */
  set(fetchedAt: number | null, cached?: boolean): void;
}

/**
 * The header's "Fetched 2 min ago" (#138), the exact date and time in its tooltip. Its own timer
 * keeps the text current every minute; nothing else redraws.
 */
export function fetchedLabel(): FetchedLabel {
  const el = h('span', { class: 'muted fetched' });
  let at: number | null = null;
  let fromCache = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const show = (): void => {
    clearTimeout(timer);
    el.textContent = at === null ? '' : `Fetched ${ago(at, Date.now())}${fromCache ? ' (cached)' : ''}`;
    el.title = at === null ? '' : `Fetched ${new Date(at).toLocaleString()}`;
    // Next when the text changes: on the minute since the fetch.
    if (at !== null) timer = setTimeout(show, 60_000 - ((((Date.now() - at) % 60_000) + 60_000) % 60_000));
  };
  return {
    el,
    set(fetchedAt, cached = false) {
      const next = fetchedAt ? fetchedAt * 1000 : null;
      if (next === at && cached === fromCache) return;
      at = next;
      fromCache = cached;
      show();
    },
  };
}
