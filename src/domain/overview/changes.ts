import type { Iteration } from '../../api/generated/Iteration';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import { hashScope } from '../hash';
import { isShownCard } from '../mapModel';
import { isBlocked, isDone } from '../workspace';

// What stays on the computer about an item. No title and no user name: the panel reads titles from the loaded data.
export interface KeptItem extends Pick<
  WorkItem,
  'id' | 'item_type' | 'state' | 'state_category' | 'points' | 'iteration'
> {
  blocked: boolean;
  // Whose pace the forecast uses for it; absent for the default team or without several teams.
  team?: string;
}

export type KeptSprint = Pick<Iteration, 'path' | 'name' | 'start' | 'finish'>;

export interface Kept {
  items: readonly KeptItem[];
  sprints: readonly KeptSprint[];
}

type StateOf = Pick<KeptItem, 'state' | 'state_category'>;

export type Change =
  | { kind: 'new'; id: number; item: KeptItem }
  | { kind: 'gone'; id: number }
  | { kind: 'finished' | 'reopened' | 'removed' | 'state'; id: number; to: StateOf }
  | { kind: 'moved'; id: number; from: string; to: string }
  | { kind: 'estimate'; id: number; from: number | null; to: number | null }
  | { kind: 'blocked' | 'unblocked'; id: number }
  | { kind: 'type'; id: number; to: string };

export function keptItem(it: WorkItem, profile: Profile, team?: string): KeptItem {
  const { id, item_type, state, state_category, points, iteration } = it;
  const kept = { id, item_type, state, state_category, points, iteration, blocked: isBlocked(it, profile) };
  return team === undefined ? kept : { ...kept, team };
}

// `own` limits both sides to the chosen team, so lanes never add or remove an item. A hidden state takes an item out
// of every view; one that ended in a hidden state stays, because it is finished and not missing.
export function keptItems(
  items: Iterable<WorkItem>,
  own: (it: WorkItem) => boolean,
  profile: Profile,
  teams?: ReadonlyMap<number, string>,
): KeptItem[] {
  const shown = isShownCard(profile);
  const out: KeptItem[] = [];
  for (const it of items) if (own(it) && (shown(it) || isDone(it))) out.push(keptItem(it, profile, teams?.get(it.id)));
  return out;
}

// Everything that decides which items are in the list and how their states read. When it differs from the kept one,
// a difference between the two lists can come from the settings, so the lists are not compared.
// Hashed, because it is saved with the copy and a project filter can name people.
export function comparable(profile: Profile, overlay: unknown): string {
  const { levels, types, hidden_types, hidden_states, blocked_states, dependency_types, fields } = profile;
  const states = types.map((t) => [t.name, t.states.map((s) => [s.name, s.category])]);
  const read = [fields.points, fields.blocked_flag, fields.area_path];
  const rules = [
    levels.map((l) => l.types),
    states,
    hidden_types,
    hidden_states,
    blocked_states,
    dependency_types,
    read,
    overlay,
  ];
  return hashScope(JSON.stringify(rules));
}

const lastPart = (path: string): string => path.split('\\').pop() ?? path;
const parentOf = (path: string): string => path.split('\\').slice(0, -1).join('\\');

// Azure DevOps gives no lasting id for a sprint here, only its path. A renamed sprint would read as if all its items
// had moved, so a path that is gone stands for the one new path with the same dates and the same name or parent.
export function renamedSprints(before: readonly KeptSprint[], now: readonly KeptSprint[]): Map<string, string> {
  const old = new Set(before.map((s) => s.path));
  const current = new Set(now.map((s) => s.path));
  const added = now.filter((s) => !old.has(s.path));
  const out = new Map<string, string>();
  const undated = (s: KeptSprint): boolean => s.start === null && s.finish === null;
  const lost = before.filter((s) => undated(s) && !current.has(s.path));
  for (const s of lost) {
    // Without dates only the place is left to go by: one gone and one new under the same parent.
    const beside = (n: KeptSprint): boolean => parentOf(n.path) === parentOf(s.path);
    const [only, ...others] = added.filter((n) => undated(n) && beside(n));
    if (only && others.length === 0 && lost.filter(beside).length === 1) out.set(s.path, only.path);
  }
  for (const s of before) {
    if (current.has(s.path) || s.start === null || s.finish === null) continue;
    const same = added.filter(
      (n) =>
        n.start === s.start &&
        n.finish === s.finish &&
        (lastPart(n.path) === lastPart(s.path) || parentOf(n.path) === parentOf(s.path)),
    );
    const [only] = same;
    if (only && same.length === 1) out.set(s.path, only.path);
  }
  return out;
}

function stateChange(a: KeptItem, b: KeptItem): Change[] {
  if (a.state === b.state && a.state_category === b.state_category) return [];
  const to = { state: b.state, state_category: b.state_category };
  const change = (kind: 'finished' | 'reopened' | 'removed' | 'state'): Change[] => [{ kind, id: b.id, to }];
  if (a.state_category !== b.state_category) {
    if (b.state_category === 'completed') return change('finished');
    if (b.state_category === 'removed') return change('removed');
    if (isDone(a)) return change('reopened');
  }
  return change('state');
}

// Every difference except the forecast team, also those no list shows: applied to `before`, the changes give `now`.
export function changesBetween(before: Kept, now: Kept): Change[] {
  const renamed = renamedSprints(before.sprints, now.sprints);
  const old = new Map(before.items.map((it) => [it.id, it]));
  const out: Change[] = [];
  for (const b of now.items) {
    const a = old.get(b.id);
    old.delete(b.id);
    if (!a) {
      out.push({ kind: 'new', id: b.id, item: b });
      continue;
    }
    const from = renamed.get(a.iteration) ?? a.iteration;
    out.push(...stateChange(a, b));
    if (from !== b.iteration) out.push({ kind: 'moved', id: b.id, from, to: b.iteration });
    if (a.points !== b.points) out.push({ kind: 'estimate', id: b.id, from: a.points, to: b.points });
    if (a.blocked !== b.blocked) out.push({ kind: b.blocked ? 'blocked' : 'unblocked', id: b.id });
    if (a.item_type !== b.item_type) out.push({ kind: 'type', id: b.id, to: b.item_type });
  }
  for (const id of old.keys()) out.push({ kind: 'gone', id });
  return out;
}
