/** Numbers shared by the pace calculations and their charts. */

/** `12` or `12.5`: whole numbers as they are, others to one decimal. */
export function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

/** "1 item", "2.5 days", with `formatNumber`. */
export function plural(n: number, word: string): string {
  return `${formatNumber(n)} ${word}${n === 1 ? '' : 's'}`;
}

/**
 * The `p`-th percentile (0-100) of `values` by the nearest-rank method: the smallest value that
 * at least `p` percent of the values do not exceed. Null for no values.
 */
export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] ?? null;
}
