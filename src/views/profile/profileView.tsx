import {
  Accordion,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Text,
  type AccordionToggleData,
} from '@fluentui/react-components';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { AppError } from '../../api/generated/AppError';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { Settings } from '../../api/generated/Settings';
import {
  activeProject,
  EMPTY_OVERLAY,
  profileNotice,
  projectsUsing,
  withCollectionDefault,
  withProcessDefault,
} from '../../domain/settings';
import { projectNames } from '../../domain/projects';
import type { Store } from '../../state/store';
import { useAppState } from '../app/hooks';
import { closesOn, openDialog } from '../settings/dialog';
import '../../styles/profile.css';
import { customNames, type CustomNames, type Target } from './detectionNotes';
import * as edit from './profileEdit';
import { mergeDetected, mergeLine } from './profileMerge';
import { nameList, ProfilesList } from './profileList';
import { Guide, jumpToTarget, NotesPanel } from './profileNotesPanel';
import { EditorSections, ProfileName, sectionItem } from './profileSections';

/** Who saved the shared profile last, and when (Unix seconds). */
export interface SavedInfo {
  saved_by: string;
  saved_at: number;
}

export interface ProfileOptions {
  onSaved?: () => void;
  /**
   * Who saved the profile last, shown under the heading. Read on each render. The web
   * extension passes its shared profile's author; the desktop passes nothing and shows nothing.
   */
  savedInfo?: () => SavedInfo | null;
  /** Open on the "Detect process" / "Load preset" step even when the project has a profile. */
  guide?: boolean;
  /**
   * Run "Detect process" on opening (the shell's re-detect prompt). The result is a draft to
   * review; the saved profile stays until it is saved.
   */
  detect?: boolean;
}

/** Longest author name shown; longer ones are cut. */
const MAX_SAVED_BY = 100;

/** "Last saved by <name> on <date>", or null when unknown. */
export function savedLine(info: SavedInfo | null | undefined): string | null {
  if (!info || !info.saved_by || !Number.isFinite(info.saved_at)) return null;
  // The name comes from shared extension data, which any Reader can write: keep it short.
  const name = info.saved_by.length > MAX_SAVED_BY ? `${info.saved_by.slice(0, MAX_SAVED_BY)}…` : info.saved_by;
  return `Last saved by ${name} on ${new Date(info.saved_at * 1000).toLocaleString()}`;
}

/** The accordion items open at first: the sections shown before they could fold. */
const OPEN_AT_FIRST = ['levels', 'types', 'states'];

function ProfileView({ store, opts, close }: { store: Store; opts: ProfileOptions; close: () => void }) {
  const snap = useAppState((s) => s.snapshot);
  const busy = useAppState((s) => s.busy);
  const err = useAppState((s) => s.error);
  const [draft, setDraft] = useState<Profile | null>(() => (opts.guide ? null : (snap?.profile ?? null)));
  /** What the notes panel reflects: the draft, but a field's keystrokes count once the field is left. */
  const [notesBase, setNotesBase] = useState<Profile | null>(draft);
  /** The active project's overlay: the area path and WIQL filter are edited here, saved with the profile. */
  const [overlay, setOverlay] = useState<ProjectOverlay>(() => activeProject(snap?.settings)?.overlay ?? EMPTY_OVERLAY);
  const [notes, setNotes] = useState<DetectionNote[]>([]);
  /** The preset the last detection found closest, for the summary line. */
  const [closestPreset, setClosestPreset] = useState<string | null>(null);
  /** The project's custom text fields from the last detection: blocked reason suggestions. */
  const [customText, setCustomText] = useState<string[]>([]);
  /** The project's custom states and types from the last detection: blocked and external suggestions. */
  const [custom, setCustom] = useState<CustomNames>({ states: [], types: [] });
  /** What the last detection kept of the profile and added to it, and what it changed against it. */
  const [merged, setMerged] = useState<{ line: string | null; notes: string[] } | null>(null);
  /**
   * The profile "Detect or preset…" left (the draft then): a detection merges into it, so the
   * settings set by hand stay. A preset or an import replaces it.
   */
  const [left, setLeft] = useState<Profile | null>(null);
  const [presets, setPresets] = useState<Profile[] | null>(null);
  const [message, setMessage] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const [ioText, setIoText] = useState('');
  /** View state kept across re-renders and Detect or preset: open accordion items, categories per type, details. */
  const [open, setOpen] = useState<string[]>(OPEN_AT_FIRST);
  const [ui, setUiState] = useState({ perType: false, details: false });
  /** Warnings of the detection notes opened with Review (by index). */
  const [openNotes, setOpenNotes] = useState<ReadonlySet<number>>(() => new Set());
  /** Saving over a profile other projects use: ask whether to change it for all or fork it. */
  const [askShared, setAskShared] = useState(false);
  /** The main button of the actions, which change with `askShared`: it takes the focus on the swap. */
  const mainBtn = useRef<HTMLButtonElement>(null);
  const askedBefore = useRef(askShared);
  useLayoutEffect(() => {
    if (askedBefore.current === askShared) return;
    askedBefore.current = askShared;
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (askShared || lost) mainBtn.current?.focus();
  }, [askShared]);
  /** The draft was detected, picked from the presets or imported, not edited from the saved one. */
  const [fresh, setFresh] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  /** The latest draft and overlay, for the steps that read them after an await. */
  const latest = useRef({ draft, overlay });
  useLayoutEffect(() => {
    latest.current = { draft, overlay };
  });
  const presetLoad = useRef<Promise<Profile[] | AppError> | null>(null);
  /** False once the dialog is closed: the steps after an await stop there. */
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  const openItem = (item: string, on: boolean): void =>
    setOpen((o) => (on ? (o.includes(item) ? o : [...o, item]) : o.filter((x) => x !== item)));
  const setUi = (key: keyof typeof ui, on: boolean): void => setUiState((u) => ({ ...u, [key]: on }));
  const apply = (next: Profile, live = false): void => {
    setDraft(next);
    if (!live) setNotesBase(next);
    setMessage(null);
    setAskShared(false);
  };
  const resetNotes = (): void => {
    setOpenNotes(new Set());
    setNotes([]);
    setMerged(null);
    setLeft(null);
  };

  /**
   * Saves settings changed here (defaults). The token field is left blank, so it is kept. A
   * draft with unsaved changes (or detected, picked or imported) is kept.
   */
  async function saveDefaults(next: (s: Settings) => Settings): Promise<boolean> {
    const s = store.get().snapshot?.settings;
    if (!s) return false;
    const saved = store.get().snapshot?.profile ?? null;
    const unsaved = fresh || (draft !== null && JSON.stringify(draft) !== JSON.stringify(saved));
    const ok = await store.saveSettings({ settings: next(s), token: '' });
    if (!alive.current) return ok;
    const after = store.get().snapshot?.profile ?? null;
    // The project now follows another profile: edit that one.
    if (ok && after?.id !== saved?.id && !unsaved) {
      setDraft(after);
      setNotesBase(after);
      setNotes([]);
      setAskShared(false);
      setFresh(false);
    }
    return ok;
  }

  /**
   * "Use the collection default" for a project whose process has no profile: when the process
   * is known, the collection default becomes that process's default, so the next project on
   * it reuses the profile too. While it is unknown there is nothing to record.
   */
  async function keepCollectionDefault(templateId: string, profileId: string): Promise<void> {
    if (templateId && !(await saveDefaults((s) => withProcessDefault(s, templateId, profileId)))) return;
    if (!alive.current) return;
    close();
    opts.onSaved?.();
  }

  /** The preset, plus the states the server has and the preset lacks, when the server answers. */
  async function applyPreset(p: Profile | undefined): Promise<void> {
    if (!p) return;
    const d = await store.detectQuiet();
    if (!alive.current) return;
    resetNotes();
    apply('profile' in d ? edit.addServerStates(p, d.profile) : p);
    setFresh(true);
  }

  /**
   * The presets, for the area path field of a profile without one: loaded once, quietly, one load
   * at a time; a failed load is tried again next time.
   */
  function presetsForFields(): Promise<Profile[] | AppError> {
    presetLoad.current ??= store.presets().then((p) => {
      if (!Array.isArray(p)) presetLoad.current = null;
      return p;
    });
    return presetLoad.current;
  }

  function detect(): Promise<void> {
    // The profile a detection merges into: the one being edited, else the one "Detect or preset…"
    // left. None (detection replaces) for a project on a profile of another process.
    const base = profileNotice(store.get().snapshot)?.kind === 'unknown_process' ? null : (draft ?? left);
    return store.detectProfile().then((d) => detected(d, base));
  }

  /** Takes in a detection's answer (none: it failed, said by the store). */
  async function detected(d: Awaited<ReturnType<Store['detectProfile']>>, base: Profile | null): Promise<void> {
    if (!d || !alive.current) return;
    // The warnings of another detection: none open.
    setOpenNotes(new Set());
    setNotes(d.notes);
    setClosestPreset((d.closest_preset as string | null | undefined) ?? null);
    // Added in 0.7: a host without them suggests nothing, and keeps the fields unchecked.
    const text = (d.custom_text_fields as string[] | undefined) ?? [];
    setCustomText(text);
    let next = d.profile;
    if (base) {
      const r = mergeDetected(base, d.profile, (d.server_fields as string[] | undefined) ?? []);
      setMerged({ line: mergeLine(r), notes: r.notes });
      next = r.profile;
    } else setMerged(null);
    apply(next);
    setLeft(null);
    setFresh(true);
    const all = await presetsForFields();
    if (!alive.current) return;
    setCustom(Array.isArray(all) ? customNames(next, all) : { states: [], types: [] });
  }

  async function loadPresets(): Promise<void> {
    const all = await store.listPresets();
    if (alive.current) setPresets(all ?? null);
  }

  /** Users of the project's profile, this project included. */
  const users = (): number => {
    const s = store.get().snapshot;
    return s?.profile ? projectsUsing(s, s.profile.id).length : 0;
  };

  /**
   * Gives a draft without an area path field, for a project with an area path, the field the
   * presets name (`presetAreaPathField`), with a notice; or says to set it when no preset names
   * one, or that the presets could not be read.
   */
  async function fillAreaPathField(): Promise<void> {
    const all = await presetsForFields();
    if (!alive.current) return;
    const { draft: d, overlay: o } = latest.current;
    if (!d || !edit.needsAreaPathField(d, o.area_path)) return;
    if (!Array.isArray(all)) {
      setMessage({
        kind: 'error',
        text: `This project has an area path, but the profile names no area path field, and the presets could not be read (${all.message}). Set it under Fields.`,
      });
      return;
    }
    const field = edit.presetAreaPathField(d, all);
    if (!field) {
      setMessage({
        kind: 'error',
        text: 'This project has an area path, but the profile names no area path field. Set it under Fields.',
      });
      return;
    }
    apply(edit.setField(d, 'area_path', field));
    setMessage({
      kind: 'info',
      text:
        `The profile named no area path field: it now uses ${field} (see Fields). Save to keep it.` +
        (users() > 1
          ? ' The profile is shared: on Save, choose to change it for all its projects or to fork a copy for this one.'
          : ''),
    });
  }

  const jump = (t: Target): boolean =>
    !!body.current && jumpToTarget(body.current, t, (section) => flushSync(() => openItem(sectionItem(section), true)));

  /**
   * Saves the draft for the active project. `fork`: as a new profile pinned on this project,
   * for its process; otherwise it replaces the project's profile, for every project using it.
   */
  function saveDraft(fork: boolean): void {
    // Busy: a save is already on its way (e.g. a double click).
    if (!draft || store.get().busy) return;
    // An area path needs an area path field: a profile without one (from 0.3) takes the presets'
    // one, or the user is told to set it. Nothing is saved now: the notice says what changed (and
    // for how many projects), and a second Save keeps it.
    if (edit.needsAreaPathField(draft, overlay.area_path)) {
      setAskShared(false);
      void fillAreaPathField();
      return;
    }
    const s = store.get().snapshot;
    const current = s?.profile ?? null;
    const project = activeProject(s?.settings);
    let next: Profile;
    if (fork) {
      const name = current && project && draft.name === current.name ? `${draft.name} (${project.name})` : draft.name;
      const template = project?.process_template_id || draft.process_template_id;
      next = { ...draft, id: '', name, process_template_id: template };
    } else {
      // The replaced profile keeps its own process: a draft (detected, preset or imported from
      // a file) names one only for a profile that has none yet.
      const template = current?.process_template_id || draft.process_template_id;
      next = { ...draft, id: current?.id ?? '', process_template_id: template };
    }
    void store.saveProfile(next, overlay).then((ok) => {
      if (!ok || !alive.current) return;
      close();
      opts.onSaved?.();
    });
  }

  function save(): void {
    if (!draft) return;
    // A new draft for a project on the collection default is for that project's process: saved
    // as a new profile, pinned on the project, never over the collection default. A profile
    // other projects use: ask first. Otherwise the project's profile is replaced, as before:
    // a detected, preset or imported draft takes its id.
    if (fresh && store.get().snapshot?.profile_source === 'collection_default') saveDraft(true);
    else if (users() > 1) setAskShared(true);
    else saveDraft(false);
  }

  const note = (kind: 'error' | 'info', text: string): void => setMessage({ kind, text });

  /** "Detect or preset…": back to the guide. The saved profile stays until a new one is saved. */
  function toGuide(): void {
    setLeft(draft);
    setDraft(null);
    setNotes([]);
    setAskShared(false);
  }

  const onOpen = useEffectEvent(() => {
    if (opts.detect) void detect();
  });
  // Once per dialog: StrictMode's second mount does not detect again.
  const opened = useRef(false);
  useEffect(() => {
    if (opened.current) return;
    opened.current = true;
    onOpen();
  }, []);

  // The heading, the notices.
  const saved = savedLine(opts.savedInfo?.());
  const notice = profileNotice(snap);
  const others = (() => {
    if (!snap?.profile) return null;
    const self = activeProject(snap.settings)?.id;
    const ids = projectsUsing(snap, snap.profile.id).filter((id) => id !== self);
    return ids.length === 0 ? null : nameList(projectNames(snap.settings, ids), ids.length);
  })();
  const noticeText = !others
    ? (notice?.text ?? null)
    : notice?.kind === 'shared'
      ? `Uses profile "${snap?.profile?.name ?? ''}", shared with ${others}.`
      : notice
        ? `${notice.text} Shared with ${others}.`
        : `Shared with ${others}.`;
  const unknownProcess = notice?.kind === 'unknown_process' ? notice : null;
  /** "Use the collection default", offered while the project's process has no profile. */
  const useDefault = (): void => {
    if (unknownProcess) void keepCollectionDefault(unknownProcess.templateId, unknownProcess.profileId);
  };
  const keepDefault = unknownProcess && <Button onClick={useDefault}>Use the collection default</Button>;
  const n = users();
  const sharedName = snap?.profile?.name ?? '';

  return (
    <DialogBody>
      <DialogTitle>{draft ? 'Profile' : 'Set up the process profile'}</DialogTitle>
      <DialogContent className="settings-form profile-form" ref={body}>
        {saved && (
          <Text size={200} className="settings-hint">
            {saved}
          </Text>
        )}
        {noticeText && (
          <MessageBar intent={unknownProcess ? 'warning' : 'info'} layout="multiline">
            <MessageBarBody>{noticeText}</MessageBarBody>
            {unknownProcess && draft && (
              <MessageBarActions>
                <Button onClick={toGuide}>Detect or pick a preset…</Button>
                {keepDefault}
              </MessageBarActions>
            )}
          </MessageBar>
        )}
        {err && (
          <MessageBar intent="error">
            <MessageBarBody>{err.message}</MessageBarBody>
          </MessageBar>
        )}
        {message && (
          <MessageBar intent={message.kind}>
            <MessageBarBody>{message.text}</MessageBarBody>
          </MessageBar>
        )}
        {draft && notesBase && notes.length > 0 && (
          <NotesPanel
            p={notesBase}
            draft={draft}
            notes={notes}
            closestPreset={closestPreset}
            merged={merged}
            customText={customText}
            custom={custom}
            apply={apply}
            jump={jump}
            openNotes={openNotes}
            onOpenNote={(i, on) =>
              setOpenNotes((cur) => {
                const next = new Set(cur);
                if (on) next.add(i);
                else next.delete(i);
                return next;
              })
            }
            details={ui.details}
            onDetails={(on) => setUi('details', on)}
          />
        )}
        {draft && <ProfileName p={draft} apply={apply} />}
        {!draft && (
          <Guide
            presets={presets}
            keepDefault={keepDefault}
            onDetect={() => void detect()}
            onLoadPresets={() => void loadPresets()}
            onUsePreset={(p) => void applyPreset(p)}
          />
        )}
        <Accordion
          multiple
          collapsible
          openItems={open}
          onToggle={(_, d: AccordionToggleData<string>) => setOpen(d.openItems)}
        >
          {draft && (
            <EditorSections
              p={draft}
              apply={apply}
              ui={ui}
              setUi={setUi}
              customText={customText}
              onCommit={() => setNotesBase(latest.current.draft)}
              overlay={overlay}
              setOverlay={(next) => {
                setOverlay(next);
                setMessage(null);
              }}
              onAreaPathChange={() => {
                const { draft: d, overlay: o } = latest.current;
                if (d && edit.needsAreaPathField(d, o.area_path)) void fillAreaPathField();
              }}
              ioText={ioText}
              setIoText={setIoText}
              onImport={(parsed) => {
                apply(parsed.profile);
                setFresh(true);
                if (parsed.wiqlFilter !== null) setOverlay({ ...overlay, wiql_filter: parsed.wiqlFilter });
                resetNotes();
              }}
              note={note}
            />
          )}
          <ProfilesList store={store} makeDefault={(id) => void saveDefaults((s) => withCollectionDefault(s, id))} />
        </Accordion>
        {draft && askShared && n > 1 && (
          <MessageBar intent="warning" layout="multiline">
            <MessageBarBody>
              {`"${sharedName}" is used by ${n} projects. Change it for all ${n} projects, or fork a copy for this project only?`}
            </MessageBarBody>
          </MessageBar>
        )}
      </DialogContent>
      <DialogActions>
        {draft && askShared && n > 1 ? (
          <>
            <Button onClick={() => setAskShared(false)}>Back</Button>
            <Button disabled={busy} onClick={() => saveDraft(true)}>
              Fork a copy for this project
            </Button>
            <Button appearance="primary" ref={mainBtn} disabled={busy} onClick={() => saveDraft(false)}>
              {`Change it for all ${n} projects`}
            </Button>
          </>
        ) : (
          <>
            {draft && !unknownProcess && <Button onClick={toGuide}>Detect or preset…</Button>}
            <Button onClick={close}>Close</Button>
            <Button appearance="primary" ref={mainBtn} disabled={!draft} disabledFocusable={busy} onClick={save}>
              Save profile
            </Button>
          </>
        )}
      </DialogActions>
    </DialogBody>
  );
}

function ProfileDialog({ store, opts, onClose }: { store: Store; opts: ProfileOptions; onClose: () => void }) {
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d) && onClose()}>
      <DialogSurface className="profile-dialog">
        <ProfileView store={store} opts={opts} close={onClose} />
      </DialogSurface>
    </Dialog>
  );
}

/** Opens the profile dialog: guide when there is no profile, editor otherwise. */
export function openProfile(store: Store, opts: ProfileOptions = {}): void {
  store.clearError();
  openDialog('profile', (close) => <ProfileDialog store={store} opts={opts} onClose={close} />);
}
