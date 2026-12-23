import type { KeptItem } from '../../api/generated/KeptItem';
import type { Change } from '../../domain/overview/changes';
import { formatNumber } from '../../domain/pace/stats';
import { currentPaths } from '../../domain/currentSprint';
import { hasDates } from '../../domain/sprints';
import { tellsBlocked } from '../../domain/workspace';
import type { ViewContext } from '../contract';

export interface LineItem {
  id: number;
  detail: string;
}

export interface Line {
  key: string;
  count: number;
  text: string;
  items: LineItem[];
}

type Facts = Pick<ViewContext, 'byId' | 'profile' | 'sprints' | 'asOf' | 'model' | 'forecastTeams'>;

interface Place {
  name: string;
  later: boolean;
  current: boolean;
}

// "Later" as in the Roadmap: in no sprint, or in one without dates. The first part of a path is the project itself.
function placeOf(path: string, { sprints }: Facts, running: ReadonlySet<string>): Place {
  const own = sprints.get(path);
  const name = own?.name ?? path.split('\\').slice(1).pop();
  if (name === undefined) return { name: 'Later', later: true, current: false };
  return { name, later: own !== undefined && !hasDates(own), current: running.has(path) };
}

const amount = (points: number | null): string => (points === null ? 'no points' : `${formatNumber(points)} pt`);

function estimate(from: number | null, to: number | null): string {
  if (from === null || to === null) return `from ${amount(from)} to ${amount(to)}`;
  return `from ${formatNumber(from)} to ${amount(to)}`;
}

export function changeLines(changes: readonly Change[], facts: Facts): Line[] {
  const { byId, profile } = facts;
  const running = currentPaths(facts);
  const lists = new Map<string, LineItem[]>();
  const add = (key: string, id: number, detail = ''): void => {
    const list = lists.get(key);
    if (list) list.push({ id, detail });
    else lists.set(key, [{ id, detail }]);
  };
  const currents = new Set<string>();
  const arrived = (id: number, path: string): boolean => {
    const place = placeOf(path, facts, running);
    if (!place.current) return false;
    currents.add(place.name);
    add('added', id, place.name);
    return true;
  };
  const created = (it: KeptItem): void => {
    add('new', it.id);
    if (it.state_category === 'removed') {
      add('removed', it.id);
      return;
    }
    if (it.state_category === 'completed') add('finished', it.id);
    else arrived(it.id, it.iteration);
  };
  const moved = (id: number, from: string, to: string): void => {
    if (arrived(id, to)) return;
    const place = placeOf(to, facts, running);
    if (place.later && !placeOf(from, facts, running).later) add('later', id);
    else add('moved', id, `to ${place.name}`);
  };
  // Two things are said once, each only where another line names the item: a state that is itself what blocks it,
  // and the blocked flag of an item that was finished or removed.
  const idsOf = (...kinds: Array<Change['kind']>): Set<number> =>
    new Set(changes.filter((c) => kinds.includes(c.kind)).map((c) => c.id));
  const blocked = idsOf('blocked');
  const ended = idsOf('finished', 'removed');
  for (const c of changes) {
    if ((c.kind === 'blocked' || c.kind === 'unblocked') && ended.has(c.id)) continue;
    if (c.kind === 'state' && blocked.has(c.id) && profile.blocked_states.includes(c.to.state)) continue;
    if (c.kind === 'new') created(c.item);
    else if (c.kind === 'moved') moved(c.id, c.from, c.to);
    else if (c.kind === 'estimate') add('estimate', c.id, estimate(c.from, c.to));
    else if (c.kind === 'state') add('state', c.id, `to ${c.to.state}`);
    else if (c.kind === 'type') add('type', c.id, `to ${c.to}`);
    else add(c.kind, c.id);
  }

  const [sprint] = currents;
  const texts: ReadonlyArray<readonly [string, string]> = [
    ['finished', 'finished'],
    ['added', currents.size === 1 ? `added to ${sprint}` : 'added to a current sprint'],
    ['moved', 'moved to another sprint'],
    ['later', 'moved to Later'],
    ['estimate', 'estimate changed'],
    ['new', 'new'],
    ['blocked', 'newly blocked'],
    ['unblocked', 'no longer blocked'],
    ['reopened', 'reopened'],
    ['removed', 'removed'],
    ['gone', 'no longer in this list'],
    ['state', 'changed state'],
    ['type', 'changed type'],
  ];
  // Epics and features before stories and tasks: with many changes, the first few numbers are the big ones.
  const level = (id: number): number => {
    const type = byId.get(id)?.item_type ?? '';
    const at = profile.levels.findIndex((l) => l.types.includes(type));
    return at < 0 ? profile.levels.length : at;
  };
  return texts.flatMap(([key, text]) => {
    const items = lists.get(key);
    if (!items) return [];
    const at = new Map(items.map((it) => [it.id, level(it.id)]));
    items.sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0) || a.id - b.id);
    // One current sprint is named once, in the text of the line.
    const same = key === 'added' && currents.size === 1;
    return [{ key, count: items.length, text, items: same ? items.map(({ id }) => ({ id, detail: '' })) : items }];
  });
}

export function cannotAssess({ profile }: Pick<Facts, 'profile'>): string | null {
  const missing = [
    ...(profile.fields.points === null ? ['estimates (no points field)'] : []),
    ...(tellsBlocked(profile) ? [] : ['blocked items (no blocked states)']),
  ];
  return missing.length > 0 ? `Cannot assess: ${missing.join(', ')}. Set them in Profile.` : null;
}

export const moreItems = (n: number): string => `and ${n} more`;
