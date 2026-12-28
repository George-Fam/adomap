export function formatNumber(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

// By the number as shown, so 1.04 reads '1.0 pts'.
export const pointsWord = (n: number): 'pt' | 'pts' => (formatNumber(Math.abs(n)) === '1' ? 'pt' : 'pts');

export const pointsAmount = (n: number): string => `${formatNumber(n)} ${pointsWord(n)}`;

const THOUSANDS_FROM = 10_000;

export const isShortened = (n: number): boolean => n >= THOUSANDS_FROM;

export const formatTotal = (n: number): string =>
  isShortened(n) ? `${formatNumber(Math.round(n / 100) / 10)}K` : formatNumber(n);

export function plural(n: number, word: string): string {
  return `${formatNumber(n)} ${word}${n === 1 ? '' : 's'}`;
}

export function percentile(values: readonly number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length)));
  return sorted[rank - 1] ?? null;
}
