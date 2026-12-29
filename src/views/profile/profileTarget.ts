import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { ProfileSummary } from '../../api/generated/ProfileSummary';
import type { ProfileVersion } from '../../api/generated/ProfileVersion';
import type { SaveScope } from '../../api/generated/SaveScope';
import { processProfile } from '../../domain/profileRules';
import { activeProject, projectsUsing } from '../../domain/settings';
import { plural } from '../shared/format';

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
  // The area path and the filter of the project. Null: not changed.
  overlay: ProjectOverlay | null;
  // A save was tried since the dialog opened, so a draft can be older than the profile it is for.
  tried?: true;
}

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

function namesOf(ids: readonly string[], snap: AppSnapshot): string {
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
export function unsavedElsewhere(targets: Target[], { scope, drafts, overlay }: Editing): Target[] {
  // Without any saved profile, one save takes everything.
  const settings = (t: Target) => t.scope === 'project' && !!t.start && !!overlay;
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
  return { ...editing, drafts: moved ? { ...others, [to]: moved } : others };
}

// A draft without a change would undo what a save or somebody else changed in the profile below it.
const editedOnly = (targets: Target[], drafts: Drafts): Drafts =>
  Object.fromEntries(targets.filter((t) => isEdited(t, drafts)).map((t) => [t.scope, drafts[t.scope]]));

/**
 * After a save. Takes the targets from before it, and the area path and filter if they are not
 * saved yet. Null: nothing is left to save.
 */
export function afterSave(targets: Target[], editing: Editing, overlay: ProjectOverlay | null): Editing | null {
  const others = targets.filter((t) => t.scope !== editing.scope);
  const drafts = editedOnly(others, editing.drafts);
  const scope = overlay ? 'project' : others.find((t) => drafts[t.scope])?.scope;
  return scope ? { scope, drafts, overlay, tried: true } : null;
}

/** After a refused save. Takes the targets from before it. */
export const afterRefusal = (targets: Target[], editing: Editing): Editing => ({
  ...editing,
  drafts: editedOnly(targets, editing.drafts),
  tried: true,
});

export interface SaveRequest {
  // Null: only the area path or the filter changed, so no profile is written.
  profile: Profile | null;
  // Null: the project keeps its area path and filter.
  overlay: ProjectOverlay | null;
}

/** What the host gets. Null: there is nothing to save. */
export function saveRequest(snap: AppSnapshot | null, targets: Target[], editing: Editing): SaveRequest | null {
  const { scope, drafts } = editing;
  const target = targets.find((t) => t.scope === scope);
  const profile = shownDraft(target, drafts);
  if (!target || target.gone || !profile) return null;
  // The area path and the filter belong to the project. The first save of all takes them along.
  const overlay = scope === 'project' || !snap?.profile ? editing.overlay : null;
  // A profile from before shared profiles (without an id) has to be saved with them.
  if (!hasChange(target, drafts) && (!overlay || profile.id)) return overlay && { profile: null, overlay };
  // A new profile next to the one it was copied from gets a name of its own.
  const owner = scope === 'process' ? snap?.process_name : activeProject(snap?.settings)?.name;
  const copied = !target.saved && owner && snap?.profile?.id && profile.name === snap.profile.name;
  return { profile: copied ? { ...profile, name: `${profile.name} (${owner})` } : profile, overlay };
}
