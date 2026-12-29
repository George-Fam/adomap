import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { ProfileSummary } from '../../api/generated/ProfileSummary';
import type { ProfileVersion } from '../../api/generated/ProfileVersion';
import type { SaveScope } from '../../api/generated/SaveScope';
import { processProfile } from '../../domain/profileRules';
import { hideInProject } from '../../domain/projectView';
import { activeProject, projectsUsing } from '../../domain/settings';
import { plural } from '../shared/format';
import { newlyHidden } from './projectLevels';

export interface EarlierVersion extends ProfileVersion {
  // The project's own profile from before it went back to the one of its process.
  formerOwn: boolean;
}

export interface Target {
  scope: SaveScope;
  label: string;
  hint: string;
  short: string;
  button: string;
  warning: string | null;
  // The profile that a save replaces. Null: a save makes a new one.
  saved: ProfileSummary | null;
  // Shown until somebody changes something. It can hold new fields that are not saved yet.
  start: Profile | null;
  // Saving this would change nothing. Null: there is nothing saved for this target.
  base: Profile | null;
  // The project left the group: the changes stay visible, but they cannot be saved for it.
  gone?: true;
  previous: EarlierVersion | null;
}

// Only what somebody changed, per target: an edit never moves to another target by itself.
export type Drafts = Partial<Record<SaveScope, Profile>>;

export interface Editing {
  scope: SaveScope;
  drafts: Drafts;
  // The project's own settings: area path, filter and hidden levels. Null: not changed.
  overlay: ProjectOverlay | null;
  // A save was tried since the dialog opened, so a draft can be older than the profile it is for.
  tried?: true;
  // A detection for a process without a profile, as it came, and the target whose draft it became.
  // `hidden`: the types that it hid in the project's settings, because the team hides their levels.
  found?: { profile: Profile; scope: SaveScope; hidden?: string[] };
}

const MAX_SAVED_BY = 100;

// The name comes from shared extension data, which any Reader can write: keep it short.
export const shortName = (name: string): string =>
  name.length > MAX_SAVED_BY ? `${name.slice(0, MAX_SAVED_BY)}…` : name;

const MAX_NAMES = 8;

// The web extension counts projects whose name it may not know, so total can exceed names.length.
export function nameList(names: string[], total: number): string {
  const shown = names.slice(0, MAX_NAMES);
  if (shown.length === 0) return plural(total, 'other project');
  const parts = total > shown.length ? [...shown, plural(total - shown.length, 'other')] : shown;
  return parts.length === 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

const projectName = (id: string, snap: AppSnapshot): string | undefined =>
  snap.project_names?.[id] ?? snap.settings?.projects.find((p) => p.id === id)?.name;

export function namesOf(ids: readonly string[], snap: AppSnapshot): string {
  const known = ids.map((id) => projectName(id, snap)).filter((n) => n !== undefined);
  return nameList(
    known.sort((a, b) => a.localeCompare(b)),
    ids.length,
  );
}

export const countAndNames = (ids: readonly string[], snap: AppSnapshot): string =>
  ids.some((id) => projectName(id, snap))
    ? `${plural(ids.length, 'project')}: ${namesOf(ids, snap)}`
    : plural(ids.length, 'project');

const sorted = (_: string, v: unknown): unknown =>
  typeof v === 'object' && v !== null && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)))
    : v;
const text = (p: Profile): string => JSON.stringify({ ...p, id: '', origin: null }, sorted);

export function sameContent(a: Profile | null, b: Profile | null): boolean {
  return a === b || (!!a && !!b && text(a) === text(b));
}

/** What the dialog can edit: this project first, then a group that shares its profile, then the process. */
export function profileTargets(snap: AppSnapshot | null): Target[] {
  const project = activeProject(snap?.settings);
  if (!snap?.settings || !project) return [];
  const { settings, profile } = snap;
  const role = snap.profile_role;
  const template = project.process_template_id;
  const summary = (id: string | null | undefined) => snap.profiles.find((p) => p.id === id) ?? null;
  const stored = (s: ProfileSummary | null) => s?.current?.profile ?? null;
  const earlier = (v: ProfileVersion | undefined, formerOwn = false) => (v ? { ...v, formerOwn } : null);
  const former = role === 'own' ? null : summary(project.previous_profile_id);
  const own = role === 'own' ? summary(profile?.id) : null;
  const users = projectsUsing(snap, profile?.id ?? '');
  const others = users.filter((id) => id !== project.id);
  const copy = `Saving here gives ${project.name} its own profile.`;
  const hints = {
    own: `Has its own profile. Changes affect ${project.name} only.`,
    process: `Uses the ${template ? 'process profile' : 'collection default'}. ${copy}`,
    fallback: `Uses the collection default. ${copy}`,
    shared: `${copy}${others.length > 0 ? ` ${namesOf(others, snap)} will not change.` : ''}`,
  };
  const targets: Target[] = [
    {
      scope: 'project',
      label: `This project: ${project.name}`,
      hint: role ? hints[role] : copy,
      short: project.name,
      button: `Save for ${project.name}`,
      warning: null,
      saved: own,
      start: profile,
      // A profile from before shared profiles is in no list.
      base: stored(own) ?? profile,
      previous: earlier(own?.previous) ?? earlier(former?.current, true),
    },
  ];

  if (role === 'shared' && others.length > 0) {
    const saved = summary(profile?.id);
    targets.push({
      scope: 'shared',
      label: `All ${users.length} projects sharing this profile`,
      hint: users.some((id) => projectName(id, snap)) ? namesOf(users, snap) : plural(users.length, 'project'),
      short: `all ${users.length} projects`,
      button: `Save for ${users.length} projects`,
      warning: `Saving updates all ${users.length} projects at once.`,
      saved,
      start: profile,
      base: stored(saved),
      previous: earlier(saved?.previous),
    });
  }

  const saved = summary(processProfile(settings, project));
  const reach = snap.process_projects ?? [];
  const n = reach.length;
  const name = snap.process_name;
  // They have a profile of their own, or share one.
  const except = (snap.process_exceptions ?? []).filter((id) => id !== project.id);
  const how = except.length === 1 ? 'uses another profile' : 'use other profiles';
  const kept = except.length > 0 ? ` ${namesOf(except, snap)} ${how} and will not change.` : '';
  const use = saved
    ? n > 0
      ? `Used by ${countAndNames(reach, snap)}`
      : 'Not used by any project yet'
    : `No profile yet. Saving here creates it${n > 0 ? ` for ${countAndNames(reach, snap)}` : ''}`;
  const updates = n === 1 ? namesOf(reach, snap) : `these ${n} projects at once`;
  targets.push({
    scope: 'process',
    label: !template ? 'The collection default' : name ? `The process: ${name}` : 'The process',
    // adomap knows only the projects that somebody opened with it.
    hint: `${use}.${template ? ' Other projects in this process will use it too.' : ''}`,
    short: template ? 'the process' : 'the collection default',
    button: n > 1 ? `Save for ${n} projects` : template ? 'Save for the process' : 'Save collection default',
    warning: reach.some((id) => id !== project.id) ? `Saving updates ${updates}.${kept}` : null,
    saved,
    // Never another process's profile: nothing tells for sure what a profile in use was made for.
    // The person detects one instead.
    start: role === 'process' || (!saved && !template) ? profile : stored(saved),
    base: stored(saved),
    previous: earlier(saved?.previous),
  });
  return targets;
}

/** The targets, with a group that the project left while changes for it are still here. */
export function targetsWithDrafts(targets: Target[], drafts: Drafts): Target[] {
  const [project, ...rest] = targets;
  if (!project || !drafts.shared || targets.some((t) => t.scope === 'shared')) return targets;
  const group: Target = {
    scope: 'shared',
    label: 'The projects that shared this profile',
    hint: `${project.short} no longer shares this profile, so your changes cannot be saved for these projects. To use them, choose ${project.label}.`,
    short: 'the group',
    button: 'Save',
    warning: null,
    saved: null,
    start: null,
    base: null,
    previous: null,
    gone: true,
  };
  return [project, group, ...rest];
}

/** A detection is for the process while that has no profile. `alone`: it replaces every draft. */
export const withDetected = (editing: Editing, profile: Profile, alone: boolean): Editing => ({
  ...editing,
  scope: 'process',
  drafts: alone ? { process: profile } : { ...editing.drafts, process: profile },
  found: { profile, scope: 'process' },
});

/** Null: the same settings, whatever the order of the hidden types. */
export function changedSettings(next: ProjectOverlay, saved: ProjectOverlay): ProjectOverlay | null {
  const plain = (o: ProjectOverlay) => JSON.stringify([o.area_path, o.wiql_filter, [...o.hidden_types].sort(), o.hidden_states]); // prettier-ignore
  return plain(next) === plain(saved) ? null : next;
}

/** What the team hides is a setting of the project: the detected profile can be for the whole process. */
export function withTeamHidden(editing: Editing, saved: ProjectOverlay, types: readonly string[]): Editing {
  const { found } = editing;
  const overlay = editing.overlay ?? saved;
  const hidden = found ? newlyHidden(found.profile, overlay, types) : [];
  if (!found || hidden.length === 0) return editing;
  return { ...editing, overlay: hideInProject(overlay, hidden, true), found: { ...found, hidden } };
}

/** Before another profile takes the place of the detected one. */
export function withoutTeamHidden(editing: Editing, saved: ProjectOverlay): Editing {
  const { found, overlay } = editing;
  if (!found?.hidden || !overlay) return editing;
  const { hidden, ...rest } = found;
  return { ...editing, overlay: changedSettings(hideInProject(overlay, hidden, false), saved), found: rest };
}

const dropFound = ({ found: _, ...editing }: Editing): Editing => editing;

/** The draft of the detection is replaced: with it goes what it hid in the project. */
export const withoutFound = (editing: Editing, saved: ProjectOverlay): Editing =>
  dropFound(withoutTeamHidden(editing, saved));

// The first save of all takes the project's settings along. So does the save of a detection for the process, when the
// settings hide the levels that the team hides.
function takesSettings(targets: Target[], { scope, found }: Editing): boolean {
  const saved = (at: SaveScope) => targets.find((t) => t.scope === at);
  return scope === 'project' || !saved('project')?.start || (found?.scope === scope && !!found.hidden && !saved(scope)?.saved); // prettier-ignore
}

// The project's draft is a version of what was detected for its process, and that has no profile yet.
function detectedFirst(snap: AppSnapshot | null, targets: Target[], { found }: Editing): Profile | null {
  const process = targets.find((t) => t.scope === 'process');
  const known = !!activeProject(snap?.settings)?.process_template_id;
  return found?.scope === 'project' && known && process && !process.saved ? found.profile : null;
}

// The project needs no save of its own: it will use the new profile of its process as it is, or its own did not change.
const followsProcess = (snap: AppSnapshot | null, project: Target, draft: Profile | null, first: Profile): boolean =>
  sameContent(draft, !snap?.profile || snap.profile_role === 'fallback' ? first : project.base);

/** The targets, with what a save for the project does while its process has no profile. */
export function firstSetupTargets(snap: AppSnapshot | null, targets: Target[], editing: Editing): Target[] {
  const { found, drafts } = editing;
  // Without any saved profile there is one draft, which moves along with the choice.
  const chosen = found && !snap?.profile ? { ...editing, found: { ...found, scope: 'project' as const } } : editing;
  const first = detectedFirst(snap, targets, chosen);
  const process = targets.find((t) => t.scope === 'process');
  if (!first || !process) return targets;
  return targets.map((t) => {
    if (t.scope !== 'project') return t;
    const follows = followsProcess(snap, t, drafts.project ?? first, first);
    return {
      ...t,
      hint: `The process gets the detected profile. Your changes are for ${t.short} only.`,
      button: follows ? process.button : `Save for ${t.short} and the process`,
      warning: process.warning,
    };
  });
}

export const shownDraft = (t: Target | undefined, drafts: Drafts): Profile | null =>
  t ? (drafts[t.scope] ?? t.start) : null;

export function hasChange(t: Target, drafts: Drafts): boolean {
  const shown = shownDraft(t, drafts);
  return !!shown && (!t.base || !sameContent(shown, t.base));
}

const isEdited = (t: Target, drafts: Drafts): boolean => {
  const draft = drafts[t.scope];
  return !!draft && !sameContent(draft, t.start);
};

/** The other targets with edits that a save for the chosen one leaves out. */
export function unsavedElsewhere(targets: Target[], editing: Editing): Target[] {
  const { scope, drafts, overlay } = editing;
  const settings = (t: Target) => t.scope === 'project' && !!overlay && !takesSettings(targets, editing);
  return targets.filter((t) => t.scope !== scope && (isEdited(t, drafts) || settings(t)));
}

export function canMove(targets: Target[], { drafts, tried }: Editing, from: Target, to: Target): boolean {
  if (!isEdited(from, drafts) || targets.some((t) => t.scope === to.scope && isEdited(t, drafts))) return false;
  // Between targets that show the same profile. The project can also take a profile that was detected
  // for its process, and the changes for a group that is gone.
  const detected = from.scope === 'process' && !from.start;
  if (to.scope === 'project') return !!from.gone || detected || from.start === to.start;
  return !to.gone && !from.gone && !tried && from.start === to.start;
}

export function moveDraft(editing: Editing, from: SaveScope, to: SaveScope): Editing {
  const { [from]: moved, ...others } = editing.drafts;
  const { found } = editing;
  return {
    ...editing,
    drafts: moved ? { ...others, [to]: moved } : others,
    ...(found?.scope === from && { found: { ...found, scope: to } }),
  };
}

// A draft without a change would undo what a save or somebody else changed in the profile below it.
export const editedOnly = (targets: Target[], drafts: Drafts): Drafts =>
  Object.fromEntries(targets.filter((t) => isEdited(t, drafts)).map((t) => [t.scope, drafts[t.scope]]));

/**
 * After a save. Takes the targets from before it, and the project's settings if they are not
 * saved yet. Null: nothing is left to save.
 */
export function afterSave(targets: Target[], editing: Editing, overlay: ProjectOverlay | null): Editing | null {
  const others = targets.filter((t) => t.scope !== editing.scope);
  const drafts = editedOnly(others, editing.drafts);
  const scope = overlay ? 'project' : others.find((t) => drafts[t.scope])?.scope;
  const found = editing.found && drafts[editing.found.scope] && { found: editing.found };
  return scope ? { scope, drafts, overlay, tried: true, ...found } : null;
}

/**
 * The project moved to another process while the dialog was open. A draft of the old process, or of the profile that
 * the project followed there, is not for the new one. `pinned`: the project keeps its profile.
 */
export function afterProcessChange({ found, ...editing }: Editing, pinned: boolean): Editing {
  const { project, shared } = editing.drafts;
  const drafts = pinned ? { ...(shared && { shared }), ...(project && found?.scope !== 'project' && { project }) } : {};
  const first = shared && !drafts.project && pinned ? 'shared' : 'project';
  return { ...editing, scope: pinned && editing.scope !== 'process' ? editing.scope : first, drafts };
}

/** After a refused save. Takes the targets from before it. */
export function afterRefusal(targets: Target[], editing: Editing): Editing {
  const { drafts, found } = editing;
  // It is a change even if it equals the profile in use: the process can have got its own one by now.
  const taken = found && drafts[found.scope] && { [found.scope]: drafts[found.scope] };
  return { ...editing, drafts: { ...editedOnly(targets, drafts), ...taken }, tried: true };
}

export interface SaveRequest {
  // Saved for the process before the profile: what was detected for it, without the changes for the project.
  first: Profile | null;
  scope: SaveScope;
  // Null: only the project's settings changed, so no profile is written.
  profile: Profile | null;
  // Null: the project keeps its settings.
  overlay: ProjectOverlay | null;
}

/** What the host gets. Null: there is nothing to save. */
export function saveRequest(snap: AppSnapshot | null, targets: Target[], editing: Editing): SaveRequest | null {
  const { scope, drafts } = editing;
  const target = targets.find((t) => t.scope === scope);
  const profile = shownDraft(target, drafts);
  if (!target || target.gone || !profile) return null;
  const overlay = takesSettings(targets, editing) ? editing.overlay : null;
  const first = scope === 'project' ? detectedFirst(snap, targets, editing) : null;
  if (first && followsProcess(snap, target, profile, first))
    return { first: null, scope: 'process', profile: first, overlay };
  // A profile from before shared profiles (without an id) has to be saved with them.
  if (!first && !hasChange(target, drafts) && (!overlay || profile.id))
    return overlay && { first, scope, profile: null, overlay };
  // A new profile next to the one it was copied from gets a name of its own.
  const owner = scope === 'process' ? snap?.process_name : activeProject(snap?.settings)?.name;
  const from = first ?? (snap?.profile?.id ? snap.profile : null);
  const copied = !target.saved && owner && profile.name === from?.name;
  return { first, scope, profile: copied ? { ...profile, name: `${profile.name} (${owner})` } : profile, overlay };
}
