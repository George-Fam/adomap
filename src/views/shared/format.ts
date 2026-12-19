/** Text formatting shared by the views. */

/** "12 Mar" for the date part of `iso` as written, or '' when `iso` is missing or invalid. */
export function shortDate(iso: string | null | undefined): string {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  const d = m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
}

/** The date part (`YYYY-MM-DD`) of an ISO 8601 string, or `fallback` when it is missing. */
export function isoDay(iso: string | null | undefined, fallback = ''): string {
  return iso ? iso.slice(0, 10) : fallback;
}

/** "1 card", "2 cards". */
export function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** Short label of a card's dependency wave: `W1`, `Cycle` (on a cycle) or `After cycle` (behind one). */
export function waveLabel(r: { wave: number | null; inCycle: boolean }): string {
  if (r.wave !== null) return `W${r.wave + 1}`;
  return r.inCycle ? 'Cycle' : 'After cycle';
}
