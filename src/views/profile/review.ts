import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { Snapshot } from '../../api/generated/Snapshot';
import { shownSprint } from '../../domain/currentSprint';
import { countsIn } from '../../domain/pace/input';
import { countedInput } from '../../domain/pace/points';
import { processProfile } from '../../domain/profileRules';
import { shownProfile } from '../../domain/projectView';
import { activeProject } from '../../domain/settings';
import { primaryOnly } from '../../domain/teams';
import { levelOptions, type LevelPrefs } from '../../state/mapPrefs';
import { mapOptionsFor, viewContext } from '../context';
import { statusRows } from '../overview/status';
import { plural } from '../shared/format';
import { settle, type Question, type Questions } from './processQuestions';

/**
 * What the bar and the review show. A project with its own profile that moved is asked first whether it keeps that one:
 * the answer decides which other questions there are. Without a profile for the new process there is no choice.
 */
export function shownQuestions(snap: AppSnapshot | null, asked: Questions | null): Questions | null {
  const project = activeProject(snap?.settings);
  if (!snap?.settings || !project || !asked) return null;
  const moved = asked.list.find((q) => q.kind === 'process');
  if (!moved) return asked;
  const id = processProfile(snap.settings, project);
  if (snap.profiles.some((p) => p.id === id)) return { ...asked, list: [moved] };
  const list = asked.list.filter((q) => q !== moved);
  return list.length > 0 ? { ...asked, list } : null;
}

const isLink = (q: Question): boolean => q.kind === 'line' && q.line.differences[0].part === 'link';

// The loaded items have the category that the profile gave them when they were read.
function recategorised(data: Snapshot, profile: Profile): Snapshot {
  const states = new Map(
    profile.types.flatMap((t) => t.states.map((s) => [JSON.stringify([t.name, s.name]), s.category] as const)),
  );
  const items = data.items.map((i) => {
    const state_category = states.get(JSON.stringify([i.item_type, i.state])) ?? i.state_category;
    return state_category === i.state_category ? i : { ...i, state_category };
  });
  return { ...data, items };
}

/**
 * The names of what looks different if every answer is yes. It is computed with the loaded items, and not looked up by
 * the kind of question: a new state often changes less than one thinks. New types are not loaded, so nothing is said
 * about them. Links are not in the loaded data either; Waves and Roadmap draw them.
 */
export function affected(snap: AppSnapshot, asked: Questions, prefs: LevelPrefs = {}): string[] {
  const { data, profile, fetched_at } = snap;
  const project = activeProject(snap.settings);
  if (!data || !profile || !project) return [];
  const yes = new Map(asked.list.map((q) => [q.key, q.kind === 'state' ? q.category : true] as const));
  const next = settle(snap, asked, yes);
  // Fields that are only filled in for this visit are in use already.
  const set = Object.entries(next.profile?.fields ?? {}).filter(([, v]) => v !== null);
  const after = next.profile && { ...next.profile, fields: { ...profile.fields, ...Object.fromEntries(set) } };
  const whole = project.team.trim() === '';

  const look = (p: Profile, overlay: ProjectOverlay) => {
    const seen = shownProfile(p, overlay);
    const all = primaryOnly(recategorised(data, p), seen, whole);
    const options = mapOptionsFor(all, seen, levelOptions(seen, prefs));
    const ctx = viewContext(all, seen, fetched_at, options, whole, project.team_units);
    const sprint = shownSprint(ctx);
    const items = [...ctx.byId.values()];
    const counts = countsIn(countedInput({ ...ctx, visible: () => true }, items));
    const column = sprint === null ? undefined : ctx.model.columns[sprint];
    const inSprint = items.filter((i) => column && i.iteration === column.path && ctx.isOwn(i) && counts(i));
    return [
      { name: 'Sprint', shows: inSprint.map((i) => [i.id, i.state_category, i.points]) },
      ...statusRows(ctx).map(({ name, ...shows }) => ({ name, shows })),
    ];
  };
  const before = look(profile, project.overlay);
  const then = look(after ?? profile, next.overlay ?? project.overlay);
  const changed = then.filter((x, i) => JSON.stringify(x) !== JSON.stringify(before[i])).map((x) => x.name);
  return asked.list.some(isLink) ? [...changed, 'Waves', 'Roadmap'] : changed;
}

const names = (list: readonly string[]): string => new Intl.ListFormat('en').format(list);

export function barText({ list }: Questions, views: readonly string[]): string {
  const one = list.length === 1;
  const effect = views.length > 0 ? ` ${one ? 'It affects' : 'They affect'} ${names(views)}.` : '';
  return `${plural(list.length, 'change')} ${one ? 'needs' : 'need'} your review.${effect}`;
}
