import type { AppError } from '../../api/generated/AppError';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import { activeProject, projectsUsing } from '../../domain/settings';
import { plural } from '../shared/format';
import { linkName } from './detectAgain';
import { levelPlace } from './detectReview';
import { categoryWords } from './profileEdit';
import { fieldLabel } from './profileSections';
import { nameList, namesOf, shortName } from './profileTarget';
import type { Question, Questions } from './processQuestions';

export interface Asked {
  question: string;
  hint: string;
}

const notStarted = (n: number): string => `Right now ${n === 1 ? 'it counts' : 'they count'} as not started.`;
const items = (n: number): string => plural(n, 'loaded item');
const GONE = 'Azure DevOps no longer offers it.';

function stateText({ line, items: n }: Question & { kind: 'line' }, was: string, now: string, both: string): Asked {
  const d = line.differences[0];
  if (d.kind === 'gone') return { question: `Remove the state ${d.name}?`, hint: `${GONE} No loaded items use it.` };
  if (d.kind === 'changed' || d.kind === 'conflict') {
    const hint = d.kind === 'conflict' ? both : `Right now it counts as ${was}.`;
    return { question: `Count ${d.name} as ${now}?`, hint };
  }
  const same = now === categoryWords('proposed');
  const effect =
    n === 0
      ? `It will count as ${now}. No loaded items are in it yet.`
      : `${items(n)} in ${d.name} will ${same ? 'still ' : ''}count as ${now}.${same ? '' : ` ${notStarted(n)}`}`;
  const types = line.differences.map((x) => x.type ?? '');
  return { question: `Use the new state ${d.name}?`, hint: `${effect} Used by ${nameList(types, types.length)}.` };
}

function lineText(q: Question & { kind: 'line' }, { review }: Questions, snap: AppSnapshot): Asked {
  const { line } = q;
  const d = line.differences[0];
  const words = d.part === 'state' ? categoryWords : (s: string) => s;
  const [was, now] = [words(d.profile ?? ''), words(d.process ?? '')];
  const both = `Right now: ${was}. In Azure DevOps: ${now}.`;
  if (d.part === 'state') return stateText(q, was, now, both);
  if (d.part === 'type') {
    if (d.kind === 'gone') return { question: `Remove the type ${d.name}?`, hint: `${GONE} No loaded items use it.` };
    const to = d.into ?? now;
    if (d.kind === 'new' || d.kind === 'removed') {
      const hint = `Added under level ${to}. Right now its items are not loaded.`;
      return { question: `Show the new type ${d.name}?`, hint };
    }
    const hint = d.kind === 'conflict' ? both : `Right now it is under ${was}.`;
    return { question: `Move the type ${d.name} to level ${to}?`, hint };
  }
  if (d.part === 'level') {
    if (d.kind === 'gone') {
      // Its types can still have to move, each with a question of its own.
      const hint = line.needs.length > 0 ? GONE : `${GONE} Nothing is left on it.`;
      return { question: `Remove the level ${d.name}?`, hint };
    }
    if (d.profile !== undefined) return { question: `Rename the level ${was} to ${now}?`, hint: both };
    const { place, types } = levelPlace(d, line.brings, review);
    const parts = [
      place && `${place}.`,
      types && `Includes ${types}.`,
      'Right now it is left out.',
      types ? '' : 'If you choose Yes, you will be asked which types move to it.',
    ];
    return { question: `Add the level ${d.name}?`, hint: parts.filter(Boolean).join(' ') };
  }
  if (d.part === 'link') {
    const ends = [d.name, d.process ?? d.profile ?? ''].map((n) => linkName(review, n));
    const question = `Count ${ends.join(' / ')} links as dependencies?`;
    const use = plural(q.items, 'loaded item uses', 'loaded items use');
    const hint = `${use} this link type. Right now Waves and Roadmap do not show these links.`;
    return { question, hint: q.items > 0 ? hint : both };
  }
  const label = fieldLabel(d.name);
  if (d.kind === 'gone')
    return {
      question: `Remove the field ${label}?`,
      hint: `Right now adomap uses ${was}, which Azure DevOps no longer lists.`,
    };
  if (d.profile !== undefined) return { question: `Use ${now} for ${label}?`, hint: both };
  const fields: Record<string, string | null> = { ...snap.profile?.fields };
  return {
    question: `Save the new field ${label}?`,
    hint:
      fields[d.name] === d.process
        ? 'New in this version of adomap. Used for this visit only until you save it.'
        : `Field ${now}. Right now adomap does not use it.`,
  };
}

export function questionText(q: Question, asked: Questions, snap: AppSnapshot): Asked {
  const project = activeProject(snap.settings)?.name ?? '';
  if (q.kind === 'line') return lineText(q, asked, snap);
  if (q.kind === 'state')
    return {
      question: `Use the state ${q.state} for ${q.type}?`,
      hint: `${plural(q.items, 'loaded item uses', 'loaded items use')} it, but Azure DevOps does not list it. ${notStarted(q.items)}`,
    };
  if (q.kind === 'level')
    return {
      question: `Hide the level ${q.level} in ${project}?`,
      hint: `The default team of ${project} hides it in Azure DevOps. Right now ${project} shows it${q.items > 0 ? `, with ${items(q.items)}` : ''}.`,
    };
  const process = snap.process_name ? `${snap.process_name} process` : 'process';
  return {
    question: `Use the new ${process} profile?`,
    hint: `${project} is now on ${snap.process_name ?? 'another process'}. Right now it uses its own profile from the previous process. Choosing No keeps that profile.`,
  };
}

/** The projects that the answers count for: how many, their names, and those of the others. */
export function reachOf(snap: AppSnapshot, { scope }: Questions): { count: number; names: string; others: string } {
  const active = activeProject(snap.settings)?.id ?? '';
  const ids = scope === 'process' ? (snap.process_projects ?? []) : projectsUsing(snap, snap.profile?.id ?? '');
  const all = ids.includes(active) ? ids : [active, ...ids];
  const others = all.filter((id) => id !== active);
  return { count: all.length, names: namesOf(all, snap), others: others.length > 0 ? namesOf(others, snap) : '' };
}

/** For whom the answers count: a heading, and the names below it. */
export function reachText(snap: AppSnapshot, asked: Questions): Asked {
  if (asked.scope === 'project')
    return { question: `Applies to ${activeProject(snap.settings)?.name ?? ''} only`, hint: '' };
  const { count, names } = reachOf(snap, asked);
  const on = asked.scope === 'process' ? `on ${snap.process_name ?? 'this process'}` : 'that share this profile';
  return { question: `Applies to ${plural(count, 'project')} ${on}`, hint: names };
}

export interface Refusal {
  before: AppSnapshot | null;
  after: AppSnapshot | null;
  error: AppError | null;
  // Whether questions are left. Null: not known, because the data could not be loaded.
  open: boolean | null;
  // For this project only, after the answers for all projects were saved.
  project?: string | undefined;
}

const notSaved = (project?: string): string => `answers${project ? ` for ${project}` : ''} were not saved`;

export const noLevelText = (name: string, project?: string): string =>
  `Your ${notSaved(project)}. ${name} must show at least one level. Change your answers.`;

/** Why the answers were not saved. The host tells to overwrite the other version, but answers are added to it. */
export function refusedText({ before, after, error, open, project }: Refusal): string {
  const versionOf = (snap: AppSnapshot | null) => snap?.profiles.find((p) => p.id === snap.profile?.id)?.current;
  const theirs = versionOf(after);
  const changed = !!theirs && JSON.stringify(theirs) !== JSON.stringify(versionOf(before));
  const none = open === false ? ' There is nothing left to answer.' : '';
  if (!error?.moved && changed) {
    const who = theirs.saved_by ? shortName(theirs.saved_by) : 'Someone else';
    const again = open ? ' Save again to add yours without overwriting theirs.' : none;
    return `${who} saved changes while you were reviewing, so your ${notSaved(project)}.${again}`;
  }
  const reason = error?.message ?? '';
  return `${project || !reason ? `Your ${notSaved(project)}.` : ''} ${reason}`.trim() + none;
}

/** The answers that were given in the review before the list for one project was opened. */
export function reviewAnswersText(count: number, shared: boolean, done: boolean): string {
  const one = count === 1;
  const which = one ? 'Your answer' : done ? 'Your answers' : `Your ${count} answers`;
  const verb = done ? (one ? 'was' : 'were') : 'will be';
  return `${which} from the review ${verb} saved${done ? '' : ' first'}${shared ? ' for all projects' : ''}.`;
}
