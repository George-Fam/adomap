import { h } from '../shared/dom';

/** "just now", "5 min ago", "2 h ago", "3 days ago": how long ago `at` was, at `now` (ms). */
export function ago(at: number, now: number): string {
  const min = Math.floor((now - at) / 60_000);
  if (min < 1) return 'just now';
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  if (hours < 24) return `${hours} h ago`;
  const days = Math.floor(hours / 24);
  return days === 1 ? '1 day ago' : `${days} days ago`;
}

export interface FetchedLabel {
  el: HTMLElement;
  /** The fetch time, in seconds since the epoch; null: none yet. */
  set(fetchedAt: number | null): void;
}

/**
 * The header's "Fetched 2 min ago" (#138), the exact date and time in its tooltip. Its own timer
 * keeps the text current every minute; nothing else redraws.
 */
export function fetchedLabel(): FetchedLabel {
  const el = h('span', { class: 'muted fetched' });
  let at: number | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const show = (): void => {
    clearTimeout(timer);
    el.textContent = at === null ? '' : `Fetched ${ago(at, Date.now())}`;
    el.title = at === null ? '' : `Fetched ${new Date(at).toLocaleString()}`;
    // Next when the text changes: on the minute since the fetch.
    if (at !== null) timer = setTimeout(show, 60_000 - ((((Date.now() - at) % 60_000) + 60_000) % 60_000));
  };
  return {
    el,
    set(fetchedAt) {
      const next = fetchedAt ? fetchedAt * 1000 : null;
      if (next === at) return;
      at = next;
      show();
    },
  };
}
