import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Settings } from '../../api/generated/Settings';
import { projectNames } from '../../domain/projects';
import type { Store } from '../../state/store';
import { Button } from '../shared/preact';
import { plural } from '../shared/format';
import { Fold } from './profileSections';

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

/** "Delete" then, in its place, "Confirm delete", focused (leaving it cancels it). */
function DeleteButtons({ store, id, name }: { store: Store; id: string; name: string }) {
  const [armed, setArmed] = useState(false);
  const confirm = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (armed) confirm.current?.focus();
  }, [armed]);
  const busy = store.get().busy;
  if (!armed)
    return (
      <Button label={`Delete ${name}`} disabled={busy} onClick={() => setArmed(true)}>
        Delete
      </Button>
    );
  return (
    <button
      type="button"
      ref={confirm}
      aria-label={`Confirm delete of ${name}`}
      disabled={busy}
      onBlur={() => setArmed(false)}
      onClick={() => {
        setArmed(false);
        void store.deleteProfile(id);
      }}
    >
      Confirm delete
    </button>
  );
}

export interface ProfilesListProps {
  store: Store;
  open: boolean;
  onToggle(open: boolean): void;
  /** Makes the profile `id` the collection default. */
  makeDefault(id: string): void;
}

/** Every saved profile, the projects using it, and which one is the collection default. */
export function ProfilesList({ store, open, onToggle, makeDefault }: ProfilesListProps) {
  const snap = store.get().snapshot;
  const settings = snap?.settings;
  const list = snap?.profiles ?? [];
  if (list.length === 0 || !settings) return null;
  const busy = store.get().busy;
  return (
    <Fold fold="profiles" title="Profiles of this collection" open={open} onToggle={onToggle}>
      <p class="hint">
        A project uses the profile pinned on it, else the profile of its process, else the collection default.
      </p>
      <table class="ptable">
        <tbody>
          {list.map((p) => {
            const isDefault = settings.default_profile_id === p.id;
            const processDefault = Object.values(settings.process_defaults ?? {}).includes(p.id);
            return (
              <tr key={p.id}>
                <th scope="row">{p.name}</th>
                <td>{usedBy(settings, p.projects)}</td>
                <td>
                  <div class="row">
                    {isDefault ? (
                      <strong>Collection default</strong>
                    ) : (
                      <Button
                        label={`Make ${p.name} the collection default`}
                        disabled={busy}
                        onClick={() => makeDefault(p.id)}
                      >
                        Make collection default
                      </Button>
                    )}
                    {/* No project uses it and it is no default: it can go. The host checks this again. */}
                    {p.projects.length === 0 && !isDefault && !processDefault && (
                      <DeleteButtons store={store} id={p.id} name={p.name} />
                    )}
                  </div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Fold>
  );
}
