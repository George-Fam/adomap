import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { DependencyLink } from '../../api/generated/DependencyLink';
import type { Detection } from '../../api/generated/Detection';
import type { ProcessShape } from '../../api/generated/ProcessShape';
import type { ProcessState } from '../../api/generated/ProcessState';
import type { Profile } from '../../api/generated/Profile';
import type { SaveScope } from '../../api/generated/SaveScope';
import type { StateCategory } from '../../api/generated/StateCategory';
import { hideInProject } from '../../domain/projectView';
import { compareProcess, DECLINED_PROCESS, pairLevels } from '../../domain/processDiff';
import { activeProject, projectsUsing } from '../../domain/settings';
import { applyReview, closed, reviewDetected, type Review, type ReviewLine } from './detectAgain';
import { setField } from './profileEdit';
import type { SaveRequest } from './profileTarget';
import { levelView, newlyHidden } from './projectLevels';

/** What the daily check keeps of its answer. */
export type CheckedProcess = Pick<
  Detection,
  'profile' | 'server_fields' | 'team_hidden_types' | 'link_names' | 'process_per_project'
>;

export type Question = {
  key: string;
  /** Loaded items that it is about. New types are not loaded. */
  items: number;
} & (
  | { kind: 'line'; line: ReviewLine }
  // Items use a state that the process does not list. `category`: a proposal, until then they count as not started.
  | { kind: 'state'; type: string; state: string; category: StateCategory }
  // The team hides a level that the project shows.
  | { kind: 'level'; level: string; types: string[] }
  // The project moved, and its own profile still names the old process.
  | { kind: 'process' }
);

export interface Questions {
  /** Whose profile is asked about, and so for whom an answer counts. */
  scope: SaveScope;
  /** Texts for a line need it, as in "Detect again". */
  review: Review;
  list: Question[];
  /**
   * More questions follow after an answer. An old profile is asked about levels and types first, then about states,
   * links and fields. A new level comes before the types that would move to it.
   */
  more: boolean;
  /**
   * Other projects use this profile, and their process can differ (XML). Only new things are asked about, and the starting
   * point only grows: what is gone or different here can be right in another project.
   */
  additions?: boolean;
}

/** Yes or no. For a state that the process does not list, yes is the category it gets. No answer: it stays open. */
export type Answers = ReadonlyMap<string, boolean | StateCategory>;

export interface Settled extends SaveRequest {
  /** Types that the project keeps showing, although the team hides their level. */
  shown: string[];
}

const fold = (s: string): string => s.trim().toLowerCase();
const same = (a: string, b: string): boolean => fold(a) === fold(b);
const has = (list: readonly string[], name: string): boolean => list.some((x) => same(x, name));
const used = (type: string, state: string): string => JSON.stringify([fold(type), state]);

/** Whose profile the daily check asks about. Null: nobody's. */
export function askedScope(snap: AppSnapshot | null): SaveScope | null {
  const project = activeProject(snap?.settings);
  const profile = snap?.profile;
  // A profile from before shared profiles has no id.
  if (!snap || !project || !profile?.id) return null;
  if (snap.profile_role === 'own') return 'project';
  if (!project.process_template_id) return null;
  if (snap.profile_role === 'process') return 'process';
  if (snap.profile_role !== 'shared') return null;
  // The others of the group can be on another process: then the answers are for this project only.
  const others = projectsUsing(snap, profile.id).some((id) => id !== project.id);
  const fits = [project.process_template_id, ''].includes(profile.process_template_id);
  return others && fits ? 'shared' : 'project';
}

/** The profile as it is saved. The one in use can have new fields that nobody was asked about. */
export const savedProfile = (snap: AppSnapshot): Profile | null =>
  snap.profiles.find((p) => p.id === snap.profile?.id)?.current?.profile ?? snap.profile;

export function processQuestions(snap: AppSnapshot | null, found: CheckedProcess): Questions | null {
  const scope = askedScope(snap);
  const project = activeProject(snap?.settings);
  const saved = snap && savedProfile(snap);
  if (!scope || !project || !saved || !snap.data) return null;
  const { items, unknown } = snap.data;

  // The check does not read which links are in use: the loaded items show it.
  const links = unknown?.links.filter((l) => !l.reviewed) ?? [];
  const now: ProcessShape = {
    ...(found.profile.starting_point ?? { types: [] }),
    dependencies: unknown && links.map((l) => l.link),
  };
  const start = saved.starting_point;
  const base = start && links.length > 0 ? { ...saved, starting_point: { ...start, dependencies: start.dependencies ?? [] } } : saved; // prettier-ignore
  const additions = !!found.process_per_project && scope !== 'project' && projectsUsing(snap, saved.id).some((id) => id !== project.id); // prettier-ignore
  const review = reviewDetected(
    { ...found, profile: { ...found.profile, starting_point: now } },
    base,
    items,
    additions ? 'additions' : 'all',
  );

  const teamHides = found.team_hidden_types ?? [];

  const counts = new Map<string, number>();
  for (const i of items)
    for (const k of [fold(i.item_type), used(i.item_type, i.state)]) counts.set(k, (counts.get(k) ?? 0) + 1);
  const itemsOf = ({ differences }: ReviewLine): number => {
    const keys = differences.flatMap((d) =>
      d.part === 'state' ? used(d.type ?? '', d.name) : [...(d.part === 'type' ? [d.name] : []), ...(d.types ?? [])].map(fold),
    ); // prettier-ignore
    const link = links.find((l) => differences.some((d) => d.part === 'link' && d.name === l.link.forward));
    return link?.items ?? [...new Set(keys)].reduce((n, k) => n + (counts.get(k) ?? 0), 0);
  };
  // The project would not show such a level. For a project whose team shows it, it stays open.
  const unseen = review.lines.filter(({ differences: [d] }) => d.part === 'level' && !!d.types?.length && d.types.every((t) => has(teamHides, t))); // prettier-ignore
  const { open, later } = askable(review.lines, unseen);
  const first = open.filter((l) => ['level', 'type'].includes(l.differences[0].part));
  const states = unlistedStates(review, now, snap);
  const rounds = !start && first.length > 0;
  const more = later || (rounds && (first.length < open.length || states.length > 0));
  const lines = rounds ? first : open;

  const { overlay } = project;
  const hide = newlyHidden(saved, overlay, teamHides);
  const shown = project.shown_types ?? [];
  const hidden = hideInProject(overlay, hide, true);
  const levels = saved.levels.flatMap((l): Question[] => {
    const types = l.types.filter((t) => hide.includes(t));
    if (types.every((t) => shown.includes(t)) || levelView(l, saved, hidden) !== 'hidden') return [];
    const n = types.reduce((sum, t) => sum + (counts.get(fold(t)) ?? 0), 0);
    return [{ kind: 'level', key: JSON.stringify(['hide', fold(l.name)]), items: n, level: l.name, types }];
  });
  const process = project.process_template_id;
  const moved = snap.profile_role === 'own' && saved.process_template_id !== '' && process !== '' && saved.process_template_id !== process && saved.starting_point?.fields?.[DECLINED_PROCESS] !== process; // prettier-ignore
  return {
    scope,
    review,
    list: [
      ...(moved ? [{ kind: 'process' as const, key: JSON.stringify(['process', process]), items: 0 }] : []),
      ...lines.map((line) => ({ kind: 'line' as const, key: line.key, items: itemsOf(line), line })),
      ...(rounds ? [] : states),
      ...levels,
    ],
    more,
    additions,
  };
}

const canAnswer = (l: ReviewLine): boolean => l.group !== 'removed' && !l.blocked;

// A new level is asked about before the types that a person has somewhere else and that would move to it. Asked together,
// an answer for one of them would come back as long as the level is open.
function askable(lines: readonly ReviewLine[], unseen: readonly ReviewLine[]): { open: ReviewLine[]; later: boolean } {
  // These, and what cannot be answered before them.
  const waitFor = (first: readonly ReviewLine[]): Set<string> => {
    const keys = new Set(first.map((l) => l.key));
    for (const k of keys) for (const l of lines) if (canAnswer(l) && l.needs.includes(k)) keys.add(l.key);
    return keys;
  };
  const never = waitFor(unseen);
  const rest = lines.filter((l) => !never.has(l.key));
  const levels = rest.filter(({ blocked, differences: [d] }) => d.part === 'level' && d.kind === 'new' && !blocked);
  const later = waitFor(levels);
  const open = rest.flatMap((l): ReviewLine[] => {
    if (!levels.includes(l)) return canAnswer(l) && !later.has(l.key) ? [l] : [];
    if (canAnswer(l)) return [l];
    // It brings no type of its own, so "Detect again" does not offer it.
    return rest.some((x) => canAnswer(x) && x.needs.includes(l.key)) ? [{ ...l, group: 'new' }] : [];
  });
  return { open, later: rest.some((l) => canAnswer(l) && !open.some((o) => o.key === l.key)) };
}

// Items keep a state that is gone from the process. Names are compared exactly, as when a state gets its category.
function unlistedStates(review: Review, now: ProcessShape, { data }: AppSnapshot): Question[] {
  const asked = review.lines.flatMap((l) => l.differences).filter((d) => d.part === 'state');
  // The loaded data can be older than the last answer.
  const start = review.profile.starting_point;
  const answered = start?.unlisted_states ?? {};
  const isKnown = (type: string, state: string) =>
    !!answered[type]?.includes(state) ||
    // Another project can list it.
    !!start?.types.some((t) => same(t.name, type) && t.states.some((s) => s.name === state && !s.hidden)) ||
    review.profile.types.some((t) => same(t.name, type) && t.states.some((s) => s.name === state));
  return (data?.unknown?.states ?? []).flatMap(({ item_type: type, state, items, reviewed }): Question[] => {
    const read = now.types.some((t) => same(t.name, type) && t.states.length > 0);
    if (reviewed || !read || isKnown(type, state) || asked.some((d) => same(d.type ?? '', type) && d.name === state))
      return [];
    const lists = [review.detected.types.filter((t) => same(t.name, type)), review.profile.types];
    const known = lists.flat().flatMap((t) => t.states.filter((s) => s.name === state));
    const category = known[0]?.category ?? 'proposed';
    return [{ kind: 'state', key: JSON.stringify(['unlisted', fold(type), state]), items, type, state, category }];
  });
}

// For an old profile, "in the starting point and not in the profile" means that somebody left it out. Without an answer
// that is not so, and it has to come back as new. States, links and fields are not in it before somebody is asked.
function withoutOpen(start: ProcessShape, profile: Profile, no: readonly ReviewLine[]): ProcessShape {
  const said = no.flatMap((l) => l.differences);
  const isDone = (part: string, name: string, own: ReadonlyArray<{ name: string }>) =>
    [...said.filter((d) => d.part === part), ...own].some((x) => same(x.name, name));
  const placed = [...profile.levels.flatMap((l) => l.types), ...profile.dependency_types].map((name) => ({ name }));
  const types = [...profile.types, ...placed];
  return {
    ...start,
    types: start.types.filter((t) => isDone('type', t.name, types)),
    levels: start.levels
      ?.filter((l) => isDone('level', l.name, profile.levels) || profile.levels.some((x) => x.id && x.id === l.id))
      .map((l) => ({ ...l, types: l.types.filter((t) => isDone('type', t, types)) })),
  };
}

// Everything that was in the starting point, and what is new in the reviewed one. `moved`: types that a person has on
// another level than the process, which nobody was asked about.
function grown(before: ProcessShape, reviewed: ProcessShape, moved: readonly string[]): ProcessShape {
  const add = <T>(old: readonly T[], next: readonly T[], isSame: (a: T, b: T) => boolean): T[] => [
    ...old,
    ...next.filter((x) => !old.some((o) => isSame(o, x))),
  ];
  const byName = (a: { name: string }, b: { name: string }) => same(a.name, b.name);
  const isLink = (a: DependencyLink, b: DependencyLink) =>
    [a.forward, a.reverse].some((x) => same(x, b.forward) || same(x, b.reverse));
  const isNew = (type: string) => !before.types.some((t) => same(t.name, type)) && !has(moved, type);
  const levels = reviewed.levels?.map((l) => ({ ...l, types: l.types.filter(isNew) })) ?? [];
  const pairs = pairLevels(before.levels ?? [], levels, false);
  const paired = new Set(pairs.values());
  return {
    ...reviewed,
    types: add(before.types, reviewed.types, byName).map((t) => {
      const now = reviewed.types.find((r) => byName(r, t));
      // A hidden state counts as not there.
      const isShown = (x: ProcessState) => !x.hidden || !now?.states.some((n) => byName(n, x) && !n.hidden);
      return now ? { ...t, states: add(t.states.filter(isShown), now.states, byName) } : t;
    }),
    levels: before.levels
      ? [
          ...before.levels.map((l) => ({ ...l, types: add(l.types, pairs.get(l)?.types ?? [], same) })),
          ...levels.filter((l) => !paired.has(l)),
        ]
      : reviewed.levels,
    dependencies: reviewed.dependencies && add(before.dependencies ?? [], reviewed.dependencies, isLink),
    link_types: reviewed.link_types && add(before.link_types ?? [], reviewed.link_types, isLink),
    fields: reviewed.fields && { ...reviewed.fields, ...before.fields },
  };
}

/**
 * What to save for the answers. A yes to a line whose `needs` are still open is not applied and stays open: `tick` tells
 * what it needs. `scope`: a project can also answer for itself only.
 */
export function settle(snap: AppSnapshot, q: Questions, answers: Answers, scope: SaveScope = q.scope): Settled {
  const { review, list } = q;
  const project = activeProject(snap.settings);
  const is = (key: string, answer: boolean) => answers.get(key) === answer;
  // What needs something that got a no is a no too.
  const no = new Set(review.lines.filter((l) => is(l.key, false)).map((l) => l.key));
  for (let n = -1; n !== no.size;) {
    n = no.size;
    for (const l of review.lines) if (l.needs.some((k) => no.has(k))) no.add(l.key);
  }
  const yes = list.filter((x) => is(x.key, true) && !no.has(x.key)).map((x) => x.key);
  const picked = closed(review.lines, yes);
  const answered = review.lines.filter((l) => picked.has(l.key) || no.has(l.key));
  const open = review.lines.filter((l) => !answered.includes(l));
  const states = list.flatMap((x) => (x.kind === 'state' && answers.has(x.key) ? [x] : []));
  const process = list.find((x) => x.kind === 'process');
  const template = project?.process_template_id ?? '';
  const moves = !!process && is(process.key, true);
  const stays = !!process && is(process.key, false);

  let profile: Profile | null = null;
  if (answered.length > 0 || states.length > 0 || moves || stays) {
    const keys = open.flatMap((l) => l.differences.filter((d) => d.kind !== 'removed').map((d) => d.key));
    let p = applyReview({ ...review, open: [...review.open, ...keys] }, picked);
    for (const [d] of answered.filter((l) => !picked.has(l.key)).map((l) => l.differences))
      // Otherwise the apps would go on to fill it in for each visit.
      if (d.part === 'field' && d.profile === undefined) p = setField(p, d.name as Parameters<typeof setField>[1], '');
    const unlisted = { ...p.starting_point?.unlisted_states };
    for (const { key, type, state } of states) {
      unlisted[type] = [...new Set([...(unlisted[type] ?? []), state])];
      const category = answers.get(key);
      if (typeof category !== 'string') continue;
      const add = { name: state, category, color: '' };
      p = { ...p, types: p.types.map((t) => (same(t.name, type) ? { ...t, states: [...t.states, add] } : t)) };
    }
    let start = p.starting_point;
    const before = savedProfile(snap)?.starting_point;
    if (start && !before)
      start = withoutOpen(
        start,
        p,
        review.lines.filter((l) => no.has(l.key)),
      );
    else if (start && before && q.additions) {
      const all = compareProcess(review.detected.starting_point ?? { types: [] }, review.profile).differences;
      const moved = all.filter((d) => d.part === 'type' && (d.kind === 'changed' || d.kind === 'conflict'));
      start = grown(
        before,
        start,
        moved.map((d) => d.name),
      );
    }
    if (start && stays) start = { ...start, fields: { ...start.fields, [DECLINED_PROCESS]: template } };
    const copy = scope === 'project' && snap.profile_role !== 'own';
    profile = {
      ...p,
      name: copy ? `${p.name} (${project?.name ?? ''})` : p.name,
      process_template_id: moves ? template : p.process_template_id,
      starting_point: start && states.length > 0 ? { ...start, unlisted_states: unlisted } : start,
    };
  }

  const levels = (answer: boolean) => list.flatMap((x) => (x.kind === 'level' && is(x.key, answer) ? x.types : []));
  const hide = levels(true);
  const shown = levels(false);
  return {
    first: null,
    scope,
    profile,
    overlay: project && hide.length + shown.length > 0 ? hideInProject(project.overlay, hide, true) : null,
    shown,
  };
}
