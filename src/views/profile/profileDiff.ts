import type { Level } from '../../api/generated/Level';
import type { Profile } from '../../api/generated/Profile';
import { categoryWords } from './profileEdit';
import { optionalFields } from './profileSections';

export interface SettingDifference {
  what: string;
  a: string;
  b: string;
}

const ABSENT = 'Not present';
const yes = (on: boolean): string => (on ? 'Yes' : 'No');
const union = (...lists: string[][]): string[] => [...new Set(lists.flat())];

/** The settings in which two profiles differ, in the order of the dialog. */
export function profileDifferences(a: Profile, b: Profile): SettingDifference[] {
  const out: SettingDifference[] = [];
  const add = (what: string, x: string, y: string): void => {
    if (x !== y) out.push({ what, a: x, b: y });
  };
  const flags = (x: string[], y: string[], what: (name: string) => string): void =>
    union(x, y).forEach((n) => add(what(n), yes(x.includes(n)), yes(y.includes(n))));

  const pairs = new Map<Level, Level>();
  const matches: Array<(x: Level, y: Level) => boolean> = [
    (x, y) => !!x.id && x.id === y.id,
    (x, y) => x.name === y.name,
    (x, y) => x.types.length > 0 && x.types.join('\n') === y.types.join('\n'),
  ];
  for (const match of matches)
    for (const x of a.levels.filter((l) => !pairs.has(l))) {
      const y = b.levels.find((l) => ![...pairs.values()].includes(l) && match(x, l));
      if (y) pairs.set(x, y);
    }
  a.levels.forEach((x, i) => {
    const y = pairs.get(x);
    if (y) add(`Level ${i + 1} name`, x.name, y.name);
    else add(`Has level ${x.name}`, 'Yes', 'No');
  });
  const paired = [...pairs.values()];
  b.levels.filter((l) => !paired.includes(l)).forEach((l) => add(`Has level ${l.name}`, 'No', 'Yes'));
  const inA = a.levels.filter((l) => pairs.has(l));
  const inB = b.levels.filter((l) => paired.includes(l));
  if (inA.some((l, i) => pairs.get(l) !== inB[i]))
    add('Order of levels', inA.map((l) => l.name).join(', '), inB.map((l) => l.name).join(', '));

  const typesOf = (p: Profile) => union(p.levels.flatMap((l) => l.types), p.types.map((t) => t.name)); // prettier-ignore
  const [typesA, typesB] = [typesOf(a), typesOf(b)];
  for (const t of union(typesA, typesB)) {
    const x = a.levels.find((l) => l.types.includes(t));
    const y = b.levels.find((l) => l.types.includes(t));
    if (typesA.includes(t) && typesB.includes(t) && (x ? pairs.get(x) : undefined) === y) continue;
    const place = (there: boolean, l?: Level) => (there ? (l?.name ?? 'No level') : ABSENT);
    add(`Level of ${t}`, place(typesA.includes(t), x), place(typesB.includes(t), y));
  }
  flags(a.hidden_types, b.hidden_types, (n) => `${n} is hidden`);
  flags(a.dependency_types, b.dependency_types, (n) => `${n} is external`);

  const both = a.types.flatMap((x) => {
    const y = b.types.find((t) => t.name === x.name);
    return y ? [{ type: x.name, x: x.states, y: y.states }] : [];
  });
  for (const s of union(...both.map((t) => [...t.x, ...t.y].map((st) => st.name)))) {
    const uses = both.filter((t) => [...t.x, ...t.y].some((st) => st.name === s));
    const words = (states: (typeof uses)[number]['x']): string => {
      const found = states.find((st) => st.name === s);
      return found ? categoryWords(found.category) : ABSENT;
    };
    const kinds = new Map<string, { types: string[]; x: string; y: string }>();
    for (const u of uses) {
      const [x, y] = [words(u.x), words(u.y)];
      if (x === y) continue;
      const kind = kinds.get(`${x}|${y}`) ?? { types: [], x, y };
      kind.types.push(u.type);
      kinds.set(`${x}|${y}`, kind);
    }
    for (const { types, x, y } of kinds.values())
      add(`State ${s}${types.length < uses.length ? ` (${types.join(', ')})` : ''} counts as`, x, y);
  }
  flags(a.hidden_states, b.hidden_states, (n) => `State ${n} is hidden`);
  flags(a.blocked_states, b.blocked_states, (n) => `State ${n} means blocked`);

  add('Parent link', a.links.parent, b.links.parent);
  const links = (p: Profile) => p.links.dependencies.map((d) => `${d.forward} / ${d.reverse}`).join(', ') || 'None';
  add('Dependency links', links(a), links(b));
  for (const [key, label] of optionalFields)
    add(`Field ${label}`, a.fields[key] ?? 'Not used', b.fields[key] ?? 'Not used');
  return out;
}
