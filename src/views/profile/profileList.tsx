import {
  AccordionHeader,
  AccordionItem,
  AccordionPanel,
  Badge,
  Button,
  Table,
  TableBody,
  TableCell,
  TableHeader,
  TableHeaderCell,
  TableRow,
  Text,
} from '@fluentui/react-components';
import { useLayoutEffect, useRef, useState } from 'react';
import type { AppSnapshot } from '../../api/generated/AppSnapshot';
import type { ProfileSummary } from '../../api/generated/ProfileSummary';
import { activeProject, withCollectionDefault } from '../../domain/settings';
import type { Store } from '../../state/store';
import { useAppState } from '../app/hooks';
import { countAndNames } from './profileTarget';

function DeleteButtons({ store, id, name, busy }: { store: Store; id: string; name: string; busy: boolean }) {
  const [armed, setArmed] = useState(false);
  const confirm = useRef<HTMLButtonElement>(null);
  const del = useRef<HTMLButtonElement>(null);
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

/** Which profiles belong to a process, and which to projects. The profiles of a process come first. */
export function profileRows(snap: AppSnapshot): Array<{ profile: ProfileSummary; kind: string }> {
  // Only the process of the open project has a name.
  const here = activeProject(snap.settings)?.process_template_id;
  const defaults = Object.entries(snap.settings?.process_defaults ?? {});
  const rows = snap.profiles.map((profile) => {
    const of = defaults.filter(([, id]) => id === profile.id).map(([template]) => template);
    const n = profile.projects.length;
    const name = here && of.includes(here) ? snap.process_name : undefined;
    if (of.length > 0) return { profile, first: 0, kind: name ? `Process profile: ${name}` : 'Process profile' };
    const fallback = snap.settings?.default_profile_id === profile.id;
    const former = snap.settings?.projects.find((p) => p.previous_profile_id === profile.id);
    const unused = former ? `Former profile of ${former.name}` : 'Not used';
    return {
      profile,
      first: 1,
      kind: fallback ? '' : n === 0 ? unused : n === 1 ? 'Own profile' : 'Shared profile',
    };
  });
  return rows.sort((a, b) => a.first - b.first).map(({ profile, kind }) => ({ profile, kind }));
}

export function ProfilesList({ store }: { store: Store }) {
  const snap = useAppState((s) => s.snapshot);
  const busy = useAppState((s) => s.busy);
  const settings = snap?.settings;
  if (!settings || snap.profiles.length === 0) return null;
  // A project whose process is known needs no collection default, and one profile must not become
  // the default of two processes.
  const picksDefault = !activeProject(settings)?.process_template_id;
  return (
    <AccordionItem value="profiles">
      <AccordionHeader>Profiles in this collection</AccordionHeader>
      <AccordionPanel className="profile-panel">
        <Text size={200} className="settings-hint">
          Each project uses its own profile or its process profile. The collection default applies when neither is set.
        </Text>
        <Table size="small" aria-label="Profiles in this collection">
          <TableHeader>
            <TableRow>
              <TableHeaderCell>Profile</TableHeaderCell>
              <TableHeaderCell>Used as</TableHeaderCell>
              <TableHeaderCell>Used by</TableHeaderCell>
              <TableHeaderCell aria-label="Actions" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {profileRows(snap).map(({ profile: p, kind }) => {
              const isDefault = settings.default_profile_id === p.id;
              const processDefault = Object.values(settings.process_defaults ?? {}).includes(p.id);
              return (
                <TableRow key={p.id}>
                  <TableCell role="rowheader">{p.name}</TableCell>
                  <TableCell>{kind}</TableCell>
                  <TableCell>{countAndNames(p.projects, snap)}</TableCell>
                  <TableCell>
                    <div className="settings-row">
                      {isDefault && <Badge appearance="tint">Collection default</Badge>}
                      {!isDefault && picksDefault && (
                        <Button
                          aria-label={`Make ${p.name} the collection default`}
                          disabled={busy}
                          onClick={() =>
                            void store.saveSettings({ settings: withCollectionDefault(settings, p.id), token: '' })
                          }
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
