// Finds dependency cycles as one unit and lists cards in link order, last ones first.
// Uses its own stack: one call per card overflows on chains of several thousand cards.
export function components(next: readonly number[][]): { part: Int32Array; order: number[] } {
  const part = new Int32Array(next.length).fill(-1);
  const found = new Int32Array(next.length).fill(-1);
  const low = new Int32Array(next.length);
  const tried = new Int32Array(next.length);
  const order: number[] = [];
  const open: number[] = [];
  let clock = 0;
  let parts = 0;
  for (let root = 0; root < next.length; root += 1) {
    if (found[root] !== -1) continue;
    const path = [root];
    while (path.length > 0) {
      const v = path[path.length - 1] as number;
      if (found[v] === -1) {
        found[v] = low[v] = clock;
        clock += 1;
        open.push(v);
      }
      const to = next[v]?.[tried[v] as number];
      if (to !== undefined) {
        tried[v] = (tried[v] as number) + 1;
        if (found[to] === -1) path.push(to);
        else if (part[to] === -1) low[v] = Math.min(low[v] as number, found[to] as number);
        continue;
      }
      path.pop();
      const above = path[path.length - 1];
      if (above !== undefined) low[above] = Math.min(low[above] as number, low[v] as number);
      if (low[v] !== found[v]) continue;
      let w: number;
      do {
        w = open.pop() as number;
        part[w] = parts;
        order.push(w);
      } while (w !== v);
      parts += 1;
    }
  }
  return { part, order };
}
