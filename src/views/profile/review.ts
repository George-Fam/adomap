import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { SaveScope } from '../../api/generated/SaveScope';
import type { Snapshot } from '../../api/generated/Snapshot';
import type { StateCategory } from '../../api/generated/StateCategory';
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
import { tick } from './detectAgain';
import { settle, type Answers, type Question, type Questions } from './processQuestions';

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

/** An answer, and the answers that follow from it: a line can need another one, for example its new level. */
function withAnswer(
  { list, review: { lines } }: Questions,
  answers: Answers,
  key: string,
  value: boolean | StateCategory,
): Answers {
  const next = new Map(answers).set(key, value);
  const shown = new Set(list.map((q) => q.key));
  if (value === false) {
    const no = new Set([key]);
    for (const k of no) for (const l of lines) if (l.needs.includes(k)) no.add(l.key);
    for (const k of no) if (shown.has(k)) next.set(k, false);
  } else if (lines.some((l) => l.key === key)) {
    const yes = [...answers].filter(([, a]) => a === true).map(([k]) => k);
    for (const k of tick(lines, new Set(yes), key, true)) if (shown.has(k)) next.set(k, true);
  }
  return next;
}

/** What a person said to a question, with what the question said then. */
export interface Said {
  key: string;
  value: boolean | StateCategory;
  says: string;
}

// The number of items can change with every refresh, and what the process was at the last review is not shown.
function says(q: Question, scope: SaveScope): string {
  if (q.kind === 'level') return JSON.stringify([scope, q.level, q.types]);
  if (q.kind !== 'line') return JSON.stringify([scope, q.key]);
  const { group, brings, differences } = q.line;
  return JSON.stringify([scope, group, brings, differences.map(({ start: _, ...d }) => d)]);
}

export function say(asked: Questions, said: readonly Said[], key: string, value: Said['value']): Said[] {
  const q = asked.list.find((x) => x.key === key);
  const others = said.filter((s) => s.key !== key);
  return q ? [...others, { key, value, says: says(q, asked.scope) }] : others;
}

/** Without this line, and without what needs it. */
export function unsay(asked: Questions, said: readonly Said[], key: string): Said[] {
  const left = tick(asked.review.lines, new Set(heard(asked, said).keys()), key, false);
  return said.filter((s) => left.has(s.key));
}

/**
 * The answers that count. After the profile was read again, a question can say something else under the same key, and the
 * answer to the old one is gone, together with what followed from it.
 */
export function heard(asked: Questions, said: readonly Said[]): Answers {
  let answers: Answers = new Map();
  for (const { key, value, says: then } of said) {
    const q = asked.list.find((x) => x.key === key);
    if (q && says(q, asked.scope) === then) answers = withAnswer(asked, answers, key, value);
  }
  return answers;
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
