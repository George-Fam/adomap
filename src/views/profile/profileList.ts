import type { Settings } from '../../api/generated/Settings';
import { projectNames } from '../../domain/projects';
import { withCollectionDefault } from '../../domain/settings';
import type { Store } from '../../state/store';
import { button, h } from '../shared/dom';
import { plural } from '../shared/format';

/** The "Confirm delete" button shown in the profiles fold, and how to put "Delete" back. */
export interface ArmedDelete {
  confirm: HTMLElement;
  disarm: () => void;
}

/**
 * "Atlas, Borealis and Cygnus", or "Atlas and 2 others" when only some of the `total` projects
 * have a known name (the web extension counts projects it has no settings entry for).
 */
export function nameList(names: string[], total: number): string {
  const unnamed = total - names.length;
  const parts = unnamed > 0 ? [...names, plural(unnamed, 'other')] : names;
  if (names.length === 0) return plural(total, 'other project');
  return parts.length === 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
}

/** "2 projects: Atlas, Borealis", or "0 projects". */
function usedBy(settings: Settings | null | undefined, ids: string[]): string {
  const names = projectNames(settings, ids);
  const count = plural(ids.length, 'project');
  if (names.length === 0) return count;
  return names.length === ids.length ? `${count}: ${names.join(', ')}` : nameList(names, ids.length);
}

export interface ProfilesListCallbacks {
  store: Store;
  open: boolean;
  onToggle(open: boolean): void;
  setArmed(armed: ArmedDelete | null): void;
  getArmed(): ArmedDelete | null;
  saveDefaults(next: (s: Settings) => Settings): Promise<boolean>;
  render(): void;
}

/** Every saved profile, the projects using it, and which one is the collection default. */
export function renderProfilesList(cb: ProfilesListCallbacks): HTMLElement | null {
  const snap = cb.store.get().snapshot;
  const list = snap?.profiles ?? [];
  if (list.length === 0 || !snap?.settings) return null;
  cb.setArmed(null);

  /** "Delete" then, in its place, "Confirm delete" (any other click or a render cancels it). */
  function deleteButtons(id: string, name: string): HTMLButtonElement[] {
    const busy = cb.store.get().busy;
    const confirm = button('Confirm delete', () => {
      cb.setArmed(null);
      void cb.store.deleteProfile(id).then(cb.render);
    });
    const del = button('Delete', () => {
      cb.getArmed()?.disarm();
      del.hidden = true;
      confirm.hidden = false;
      confirm.focus();
      cb.setArmed({
        confirm,
        disarm: () => {
          confirm.hidden = true;
          del.hidden = false;
          cb.setArmed(null);
        },
      });
    });
    del.setAttribute('aria-label', `Delete ${name}`);
    confirm.setAttribute('aria-label', `Confirm delete of ${name}`);
    confirm.hidden = true;
    del.disabled = confirm.disabled = busy;
    return [del, confirm];
  }

  const rows = list.map((p) => {
    const n = p.projects.length;
    const isDefault = snap.settings?.default_profile_id === p.id;
    const make = button('Make collection default', () => {
      void cb.saveDefaults((s) => withCollectionDefault(s, p.id)).then(cb.render);
    });
    make.setAttribute('aria-label', `Make ${p.name} the collection default`);
    make.disabled = cb.store.get().busy;
    const processDefault = Object.values(snap.settings?.process_defaults ?? {}).includes(p.id);
    // No project uses it and it is no default: it can go. The host checks this again.
    const del = n === 0 && !isDefault && !processDefault ? deleteButtons(p.id, p.name) : [];
    return h(
      'tr',
      {},
      h('th', { scope: 'row' }, p.name),
      h('td', {}, usedBy(snap.settings, p.projects)),
      h('td', {}, h('div', { class: 'row' }, isDefault ? h('strong', {}, 'Collection default') : make, ...del)),
    );
  });

  const d = h(
    'details',
    { class: 'group', 'data-fold': 'profiles' },
    h('summary', {}, 'Profiles of this collection'),
    h(
      'p',
      { class: 'hint' },
      'A project uses the profile pinned on it, else the profile of its process, else the collection default.',
    ),
    h('table', { class: 'ptable' }, h('tbody', {}, ...rows)),
  );
  d.open = cb.open;
  d.addEventListener('toggle', () => cb.onToggle(d.open));
  return d;
}
