import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { SaveScope } from '../../api/generated/SaveScope';
import { activeProject, EMPTY_OVERLAY, isProvisional } from '../../domain/settings';
import {
  afterProcessChange,
  afterRefusal,
  afterSave,
  editedOnly,
  profileTargets,
  targetsWithDrafts,
  withoutTeamHidden,
  type Editing,
  type SaveRequest,
  type Target,
} from './profileTarget';

export interface Place {
  id: string;
  name: string;
  template: string;
}

export function placeOf(snap: AppSnapshot | null): Place {
  const p = activeProject(snap?.settings);
  return { id: p?.id ?? '', name: p?.name ?? '', template: p?.process_template_id ?? '' };
}

/** Whether a draft or an answer from before is for something else by now. To learn an id is no change. */
export function placeChange(before: Place, now: Place): 'project' | 'process' | null {
  const learnt = before.id === '' || (isProvisional(before.id) && before.name === now.name);
  if (now.id === '') return null;
  if (before.id !== now.id && !learnt) return 'project';
  return before.template && now.template && before.template !== now.template ? 'process' : null;
}

export const NOTHING: Editing = { scope: 'project', drafts: {}, overlay: null };
export const isEmpty = (e: Editing): boolean => Object.keys(e.drafts).length === 0 && !e.overlay;

export interface SaveHost {
  snapshot: () => AppSnapshot | null;
  saveOverlay: (overlay: ProjectOverlay) => Promise<boolean>;
  saveProfile: (profile: Profile, scope: SaveScope, overlay: ProjectOverlay | null) => Promise<boolean>;
}

export interface Waited {
  change: 'project' | 'process' | null;
  // What is not saved, without what is for another project or process.
  left: Editing;
  // Says what changed, and whether something was discarded.
  text: string;
}

export interface Saved extends Waited {
  ok: boolean;
  // What was saved, also when the rest was refused or not tried any more.
  settings: boolean;
  first: boolean;
}

/** After anything that the dialog waited for. `start`: what the page knew before. */
export function afterWait(start: AppSnapshot | null, now: AppSnapshot | null, editing: Editing): Waited {
  const change = placeChange(placeOf(start), placeOf(now));
  if (!change) return { change, left: editing, text: '' };
  const pinned = now?.profile_role === 'own' || now?.profile_role === 'shared';
  const drafts = editedOnly(targetsWithDrafts(profileTargets(start), editing.drafts), editing.drafts);
  const kept = withoutTeamHidden({ ...editing, drafts }, activeProject(now?.settings)?.overlay ?? EMPTY_OVERLAY);
  const left = change === 'project' ? NOTHING : afterProcessChange(kept, pinned);
  const lost = Object.keys(left.drafts).length < Object.keys(drafts).length || (!!editing.overlay && !left.overlay);
  const { name } = placeOf(now);
  const what =
    change === 'process' ? `${name} moved to another process in Azure DevOps.` : `${name} is the open project now.`;
  const discarded = lost ? ' Your unsaved changes were discarded.' : '';
  return { change, left, text: `${what} This dialog now shows its current profile.${discarded}` };
}

/** Up to three writes, one after the other. Nothing more is written once the project moved: the rest was made before. */
export async function saveAll(
  host: SaveHost,
  targets: Target[],
  editing: Editing,
  { first, profile, overlay, scope }: SaveRequest,
): Promise<Saved> {
  const start = host.snapshot();
  const change = () => placeChange(placeOf(start), placeOf(host.snapshot()));
  // The project settings go first: a save of the profile would hide that somebody else changed them. A project without
  // a shared profile saves both at once.
  const apart = !!start?.profile?.id && !!overlay;
  const settings = apart && (await host.saveOverlay(overlay));
  let ok = !apart || settings;
  const firstSaved = ok && !change() && !!first && (await host.saveProfile(first, 'process', null));
  if (first) ok = firstSaved;
  if (ok && profile) ok = !change() && (await host.saveProfile(profile, scope, apart ? null : overlay));

  const overlayLeft = settings || (ok && overlay) ? null : editing.overlay;
  const rest = ok
    ? (afterSave(targets, editing, overlayLeft) ?? NOTHING)
    : afterRefusal(targets, { ...editing, overlay: overlayLeft });
  return { ok, settings, first: firstSaved, ...afterWait(start, host.snapshot(), rest) };
}
