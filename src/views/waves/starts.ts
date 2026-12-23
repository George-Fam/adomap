import type { WorkItem } from '../../api/generated/WorkItem';
import { components } from '../../domain/components';

export interface Reach {
  waves: number;
  points: number;
}

export interface Start {
  start: WorkItem;
  reach: Reach;
}

export interface StartInput {
  cards: readonly WorkItem[];
  after: ReadonlyMap<number, readonly number[]>;
  waves: ReadonlyMap<number, number>;
  visible: (id: number) => boolean;
}

const BATCH = 32;

export const longestFirst = (a: Start, b: Start): number =>
  b.reach.waves - a.reach.waves || b.reach.points - a.reach.points || a.start.id - b.start.id;

export function startFinder({ cards, after, waves, visible }: StartInput): (ids: readonly number[]) => Start | null {
  const index = new Map(cards.map((c, i) => [c.id, i]));
  const next = cards.map((c) => (after.get(c.id) ?? []).flatMap((id) => index.get(id) ?? []));
  const { part, order } = components(next);
  const partOf = (i: number): number => part[i] as number;
  const place = new Int32Array(cards.length);
  order.forEach((i, at) => (place[i] = at));
  const shown = cards.map((c) => visible(c.id));
  const waveOf = cards.map((c) => waves.get(c.id) ?? -1);
  const reached = new Int32Array(cards.length);
  const reachedWave = new Int32Array(waveOf.reduce((n, w) => Math.max(n, w + 1), 0));
  // The span from the lowest to the highest visible wave below a card caps the waves it can reach,
  // so measuring can stop as soon as no remaining start can win.
  const low = new Int32Array(cards.length).fill(reachedWave.length);
  const high = new Int32Array(cards.length).fill(-1);
  for (const i of order)
    for (const s of next[i] ?? []) {
      const [p, below] = [partOf(i), partOf(s)];
      if (p === below) continue;
      const w = shown[s] ? (waveOf[s] as number) : -1;
      low[p] = Math.min(low[p] as number, low[below] as number, w < 0 ? reachedWave.length : w);
      high[p] = Math.max(high[p] as number, high[below] as number, w);
    }
  const mostWaves = (i: number): number =>
    Number((waveOf[i] as number) >= 0) + Math.max(0, (high[partOf(i)] as number) - (low[partOf(i)] as number) + 1);

  const lowestBefore = new Float64Array(cards.length).fill(Infinity);
  const beaten = new Uint8Array(cards.length);

  // Drop starts that cannot win: a visible card before them reaches the same cards,
  // plus a wave, points or a lower ID of its own. In a cycle only the lowest ID counts.
  const candidates = (group: readonly number[]): number[] => {
    const starts: number[] = [];
    for (let from = 0, to = 0; from < group.length; from = to) {
      const p = partOf(group[from] as number);
      let first: number | null = null;
      let lowest = Infinity;
      let beats = beaten[p] as number;
      for (; to < group.length && partOf(group[to] as number) === p; to += 1) {
        const i = group[to] as number;
        const card = cards[i] as WorkItem;
        if (!shown[i]) continue;
        if (card.id < lowest) [first, lowest] = [i, card.id];
        if ((waveOf[i] as number) >= 0 || (card.points ?? 0) > 0) beats = 1;
      }
      if (first !== null && !beaten[p] && lowest < (lowestBefore[p] as number)) starts.push(first);
      lowest = Math.min(lowest, lowestBefore[p] as number);
      for (const i of group.slice(from, to))
        for (const s of next[i] ?? []) {
          beaten[partOf(s)] = (beaten[partOf(s)] as number) | beats;
          lowestBefore[partOf(s)] = Math.min(lowestBefore[partOf(s)] as number, lowest);
        }
      beaten[p] = 0;
      lowestBefore[p] = Infinity;
    }
    return starts;
  };

  // One bit per start, so a single pass over the group measures 32 starts.
  // Neighbouring cards reached by the same starts are added in one go.
  const measure = (group: readonly number[], batch: readonly number[]): Reach[] => {
    const own = batch.map((): Reach => ({ waves: 0, points: 0 }));
    const run = { waves: { mask: 0, sum: 0 }, points: { mask: 0, sum: 0 } };
    const add = (mask: number, key: keyof Reach, n: number): void => {
      const cur = run[key];
      if (mask === cur.mask) {
        cur.sum += n;
        return;
      }
      if (cur.sum !== 0)
        for (let rest = cur.mask; rest !== 0; rest &= rest - 1)
          (own[31 - Math.clz32(rest & -rest)] as Reach)[key] += cur.sum;
      run[key] = { mask, sum: n };
    };
    batch.forEach((i, bit) => (reached[partOf(i)] = 1 << bit));
    for (const i of group) {
      const mask = reached[partOf(i)] as number;
      if (mask === 0) continue;
      for (const s of next[i] ?? []) reached[partOf(s)] = (reached[partOf(s)] as number) | mask;
      if (!shown[i]) continue;
      add(mask, 'points', cards[i]?.points ?? 0);
      const w = waveOf[i] as number;
      if (w >= 0) reachedWave[w] = (reachedWave[w] as number) | mask;
    }
    for (const i of group) {
      reached[partOf(i)] = 0;
      const w = waveOf[i] as number;
      if (w < 0 || reachedWave[w] === 0) continue;
      add(reachedWave[w] as number, 'waves', 1);
      reachedWave[w] = 0;
    }
    add(0, 'points', 0);
    add(0, 'waves', 0);
    return own;
  };

  return (ids) => {
    const group = ids.flatMap((id) => index.get(id) ?? []).sort((a, b) => (place[b] as number) - (place[a] as number));
    const starts = candidates(group).sort((a, b) => mostWaves(b) - mostWaves(a));
    let best: Start | null = null;
    for (let from = 0; from < starts.length; from += BATCH) {
      const batch = starts.slice(from, from + BATCH);
      if (best !== null && mostWaves(batch[0] as number) < (best as Start).reach.waves) break;
      measure(group, batch).forEach((reach, bit) => {
        const found = { start: cards[batch[bit] as number] as WorkItem, reach };
        if (best === null || longestFirst(found, best) < 0) best = found;
      });
    }
    return best;
  };
}
