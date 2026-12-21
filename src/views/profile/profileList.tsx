import {
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Badge,
  Button,
  Table,
  TableBody,
  TableCell,
  TableRow,
  Text,
} from '@fluentui/react-components';
import { useLayoutEffect, useRef, useState } from 'react';
import type { Settings } from '../../api/generated/Settings';
import { projectNames } from '../../domain/projects';
import type { Store } from '../../state/store';
import { useAppState } from '../app/hooks';
import { plural } from '../shared/format';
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
function DeleteButtons({ store, id, name, busy }: { store: Store; id: string; name: string; busy: boolean }) {
  const [armed, setArmed] = useState(false);
  const confirm = useRef<HTMLButtonElement>(null);
  const del = useRef<HTMLButtonElement>(null);
  /** Disarmed with Escape: the focus goes back to Delete. */
  const back = useRef(false);
  useLayoutEffect(() => {
    if (armed) confirm.current?.focus();
    else if (back.current) {
      back.current = false;
      del.current?.focus();
    }
  }, [armed]);
  if (!armed)
    return (
      <Button ref={del} aria-label={`Delete ${name}`} disabled={busy} onClick={() => setArmed(true)}>
        Delete
      </Button>
    );
  return (
    <Button
      ref={confirm}
      aria-label={`Confirm delete of ${name}`}
      disabled={busy}
      onBlur={() => setArmed(false)}
      // Escape disarms it only; the dialog stays open.
      onKeyDown={(e) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        back.current = true;
        setArmed(false);
      }}
      onClick={() => {
        setArmed(false);
        void store.deleteProfile(id);
      }}
    >
      Confirm delete
    </Button>
  );
}

export interface ProfilesListProps {
  store: Store;
  /** Makes the profile `id` the collection default. */
  makeDefault(id: string): void;
}

/**
 * Every saved profile, the projects using it, and which one is the collection default: the
 * `profiles` item of the dialog's accordion.
 */
export function ProfilesList({ store, makeDefault }: ProfilesListProps) {
  const snap = useAppState((s) => s.snapshot);
  const busy = useAppState((s) => s.busy);
  const settings = snap?.settings;
  const list = snap?.profiles ?? [];
  if (list.length === 0 || !settings) return null;
  return (
    <AccordionItem value="profiles">
      <AccordionHeader>Profiles of this collection</AccordionHeader>
      <AccordionPanel className="profile-panel">
        <Text size={200} className="settings-hint">
          A project uses the profile pinned on it, else the profile of its process, else the collection default.
        </Text>
        <Table size="small" aria-label="Profiles of this collection">
          <TableBody>
            {list.map((p) => {
              const isDefault = settings.default_profile_id === p.id;
              const processDefault = Object.values(settings.process_defaults ?? {}).includes(p.id);
              return (
                <TableRow key={p.id}>
                  <TableCell role="rowheader">{p.name}</TableCell>
                  <TableCell>{usedBy(settings, p.projects)}</TableCell>
                  <TableCell>
                    <div className="settings-row">
                      {isDefault ? (
                        <Badge appearance="tint">Collection default</Badge>
                      ) : (
                        <Button
                          aria-label={`Make ${p.name} the collection default`}
                          disabled={busy}
                          onClick={() => makeDefault(p.id)}
                        >
                          Make collection default
                        </Button>
                      )}
                      {/* No project uses it and it is no default: it can go. The host checks this again. */}
                      {p.projects.length === 0 && !isDefault && !processDefault && (
                        <DeleteButtons store={store} id={p.id} name={p.name} busy={busy} />
                      )}
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </AccordionPanel>
    </AccordionItem>
  );
}
