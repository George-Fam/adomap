import type { ProcessShape } from '../api/generated/ProcessShape';
import type { ProcessType } from '../api/generated/ProcessType';

/** Generated processes, the same ones in every run. */
export function randomProcesses() {
  let seed = 1;
  let ids = 0;
  const is = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
  const chance = (p: number) => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647 < p;
  };
  const pick = <T>(list: readonly T[]): T => list.find((_, i) => chance(1 / (list.length - i))) ?? (list[0] as T);
  const categories = ['proposed', 'in_progress', 'completed'] as const;
  const states = () =>
    ['New', 'Open', 'Done']
      .filter(() => chance(0.6))
      .map((name) => ({ name, category: pick(categories), ...(chance(0.05) ? { hidden: true } : {}) }));
  const change = (from: ProcessShape, byPerson = false): ProcessShape => {
    const types = ['Epic', 'Story', 'Task', 'Bug', 'Spike'].flatMap((name): ProcessType[] => {
      const old = from.types.find((t) => is(t.name, name));
      if (chance(0.7)) return old ? [old] : [];
      return chance(0.4)
        ? []
        : [{ name: chance(0.9) ? name : name.toUpperCase(), states: chance(0.9) ? states() : [] }];
    });
    const old = from.levels ?? [];
    const levels = old.filter(() => chance(0.85)).map((l) => ({ ...l, types: [...l.types] }));
    const free = (byPerson ? ['Mine', 'Own', 'Big'] : ['Work', 'Plans', 'Goals', 'Extra']).filter(
      (name) => !old.some((l) => l.name === name),
    );
    for (const l of levels) if (chance(0.15)) l.name = free.pop() ?? l.name;
    // The server gives each level an id; a person adds a level without one.
    for (let k = 0; k < 2; k++) {
      const name = chance(0.25) && free.pop();
      if (name) levels.push({ name, types: [], ...(byPerson ? {} : { id: `New.${ids++}` }) });
    }
    for (const t of types) {
      if (levels.length === 0 || (old.some((l) => l.types.some((x) => is(x, t.name))) && chance(0.7))) continue;
      for (const l of levels) l.types = l.types.filter((x) => !is(x, t.name));
      if (chance(0.8)) pick(levels).types.push(t.name);
    }
    const listed = (x: string) => byPerson || types.some((t) => is(t.name, x));
    for (const l of levels) l.types = l.types.filter(listed);
    if (!byPerson && chance(0.1)) for (const l of levels) l.types = [];
    const dependencies = ['Dep', 'Gate']
      .filter(() => chance(0.6))
      .map((n) => ({ forward: `${n}.Next`, reverse: `${n}.Prev` }));
    const names = ['points', 'closed_date', 'blocked_flag'].filter(() => chance(0.7));
    return { types, levels, dependencies, fields: Object.fromEntries(names.map((k) => [k, pick(['Ex.A', 'Ex.B'])])) };
  };
  return { chance, pick, change, is };
}
