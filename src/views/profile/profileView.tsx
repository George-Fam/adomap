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
import { exactText } from '../../domain/dates';
import type { AppError } from '../../api/generated/AppError';
import type { Detection } from '../../api/generated/Detection';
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
import { useAppState, useHost } from '../app/hooks';
import { Illustration } from '../shared/illustration';
import { closesOn } from '../settings/dialog';
import '../../styles/profile.css';
import { customNames, type CustomNames, type Target } from './detectionNotes';
import { applyReview, reviewDetected, type Review } from './detectAgain';
import { DetectReview, NO_CHANGES } from './detectReview';
import * as edit from './profileEdit';
import { nameList, ProfilesList } from './profileList';
import { Guide, jumpToTarget, NotesPanel } from './profileNotesPanel';
import { EditorSections, ProfileName, sectionItem } from './profileSections';

export interface SavedInfo {
  saved_by: string;
  saved_at: number;
}

export interface ProfileOptions {
  onSaved?: () => void;
  savedInfo?: () => SavedInfo | null;
  guide?: boolean;
  detect?: boolean;
}

const MAX_SAVED_BY = 100;

export function savedLine(info: SavedInfo | null | undefined): string | null {
  if (!info || !info.saved_by || !Number.isFinite(info.saved_at)) return null;
  // The name comes from shared extension data, which any Reader can write: keep it short.
  const name = info.saved_by.length > MAX_SAVED_BY ? `${info.saved_by.slice(0, MAX_SAVED_BY)}…` : info.saved_by;
  return `Last saved by ${name} on ${exactText(new Date(info.saved_at * 1000))}`;
}

function ProfileView({ store, opts, close }: { store: Store; opts: ProfileOptions; close: () => void }) {
  const host = useHost();
  const snap = useAppState((s) => s.snapshot);
  const busy = useAppState((s) => s.busy);
  const err = useAppState((s) => s.error);
  const [draft, setDraft] = useState<Profile | null>(() => (opts.guide ? null : (snap?.profile ?? null)));
  const [notesBase, setNotesBase] = useState<Profile | null>(draft);
  const [overlay, setOverlay] = useState<ProjectOverlay>(() => activeProject(snap?.settings)?.overlay ?? EMPTY_OVERLAY);
  const [notes, setNotes] = useState<DetectionNote[]>([]);
  const [closestPreset, setClosestPreset] = useState<string | null>(null);
  const [customText, setCustomText] = useState<string[]>([]);
  const [custom, setCustom] = useState<CustomNames>({ states: [], types: [] });
  const [review, setReview] = useState<{ of: Detection; found: Review } | null>(null);
  const [left, setLeft] = useState<Profile | null>(null);
  const [presets, setPresets] = useState<Profile[] | null>(null);
  const [message, setMessage] = useState<{ kind: 'error' | 'info'; text: string } | null>(null);
  const [ioText, setIoText] = useState('');
  const [open, setOpen] = useState<string[]>([]);
  const [ui, setUiState] = useState({ perType: false, details: false });
  const [openNotes, setOpenNotes] = useState<ReadonlySet<number>>(() => new Set());
  const [askShared, setAskShared] = useState(false);
  const mainBtn = useRef<HTMLButtonElement>(null);
  const askedBefore = useRef(askShared);
  useLayoutEffect(() => {
    if (askedBefore.current === askShared) return;
    askedBefore.current = askShared;
    const lost = document.activeElement === null || document.activeElement === document.body;
    if (askShared || lost) mainBtn.current?.focus();
  }, [askShared]);
  const [fresh, setFresh] = useState(false);
  // A detected, preset or imported draft under another name than the profile in use. Not compared
  // while typing: a banner appearing above the name field would move it.
  const [renamed, setRenamed] = useState(false);
  const noteName = (name: string): void => setRenamed(name !== store.get().snapshot?.profile?.name);
  const body = useRef<HTMLDivElement>(null);
  const latest = useRef({ draft, overlay });
  useLayoutEffect(() => {
    latest.current = { draft, overlay };
  });
  const presetLoad = useRef<Promise<Profile[] | AppError> | null>(null);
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
    setLeft(null);
  };

  async function saveDefaults(next: (s: Settings) => Settings): Promise<boolean> {
    const s = store.get().snapshot?.settings;
    if (!s) return false;
    const saved = store.get().snapshot?.profile ?? null;
    const unsaved = fresh || (draft !== null && JSON.stringify(draft) !== JSON.stringify(saved));
    const ok = await store.saveSettings({ settings: next(s), token: '' });
    if (!alive.current) return ok;
    const after = store.get().snapshot?.profile ?? null;
    if (ok && after?.id !== saved?.id && !unsaved) {
      setDraft(after);
      setNotesBase(after);
      setNotes([]);
      setAskShared(false);
      setFresh(false);
      setRenamed(false);
    }
    return ok;
  }

  // Record the collection default as this process's default so future projects on it reuse the profile.
  async function keepCollectionDefault(templateId: string, profileId: string): Promise<void> {
    if (templateId && !(await saveDefaults((s) => withProcessDefault(s, templateId, profileId)))) return;
    if (!alive.current) return;
    close();
    opts.onSaved?.();
  }

  async function applyPreset(p: Profile | undefined): Promise<void> {
    if (!p) return;
    const d = await store.detectQuiet();
    if (!alive.current) return;
    resetNotes();
    apply('profile' in d ? edit.addServerStates(p, d.profile) : p);
    setFresh(true);
    noteName(p.name);
  }

  function presetsForFields(): Promise<Profile[] | AppError> {
    presetLoad.current ??= store.presets().then((p) => {
      if (!Array.isArray(p)) presetLoad.current = null;
      return p;
    });
    return presetLoad.current;
  }

  function detect(): Promise<void> {
    // Do not compare with a profile from another process; replace it instead.
    const base = profileNotice(store.get().snapshot)?.kind === 'unknown_process' ? null : (draft ?? left);
    return store.detectProfile().then((d) => detected(d, base));
  }

  function detected(d: Detection | undefined, base: Profile | null): void {
    if (!d || !alive.current) return;
    if (base) {
      const found = reviewDetected(d, base, store.get().snapshot?.data?.items);
      if (found.lines.length > 0) {
        setReview({ of: d, found });
        return;
      }
      take(d, applyReview(found, new Set()));
      setMessage({ kind: 'info', text: NO_CHANGES });
    } else take(d, d.profile);
  }

  function restore(p: Profile): void {
    apply(p);
    setLeft(null);
  }

  function leaveReview(then: () => void): void {
    flushSync(() => {
      setReview(null);
      then();
    });
    // The focused button is gone.
    mainBtn.current?.focus();
  }

  function take(d: Detection, next: Profile): void {
    setOpenNotes(new Set());
    setNotes(d.notes);
    setClosestPreset((d.closest_preset as string | null | undefined) ?? null);
    // Older hosts omit custom_text_fields.
    setCustomText((d.custom_text_fields as string[] | undefined) ?? []);
    apply(next);
    setLeft(null);
    setFresh(true);
    noteName(next.name);
    void presetsForFields().then((all) => {
      if (alive.current) setCustom(Array.isArray(all) ? customNames(next, all) : { states: [], types: [] });
    });
  }

  async function loadPresets(): Promise<void> {
    const all = await store.listPresets();
    if (alive.current) setPresets(all ?? null);
  }

  const users = (): number => {
    const s = store.get().snapshot;
    return s?.profile ? projectsUsing(s, s.profile.id).length : 0;
  };

  async function fillAreaPathField(): Promise<void> {
    const all = await presetsForFields();
    if (!alive.current) return;
    const { draft: d, overlay: o } = latest.current;
    if (!d || !edit.needsAreaPathField(d, o.area_path)) return;
    if (!Array.isArray(all)) {
      setMessage({
        kind: 'error',
        text: `This project has an area path, but the profile has no area path field set, and presets could not be loaded (${all.message}). Set the area path field under Fields.`,
      });
      return;
    }
    const field = edit.presetAreaPathField(d, all);
    if (!field) {
      setMessage({
        kind: 'error',
        text: 'This project has an area path, but the profile has no area path field set. Set it under Fields.',
      });
      return;
    }
    apply(edit.setField(d, 'area_path', field));
    setMessage({
      kind: 'info',
      text:
        `Set the area path field to ${field} (under Fields). Select Save profile to keep it.` +
        (users() > 1
          ? ' Because this profile is shared, you can update it for all projects or save a copy for this project only.'
          : ''),
    });
  }

  const jump = (t: Target): boolean =>
    !!body.current && jumpToTarget(body.current, t, (section) => flushSync(() => openItem(sectionItem(section), true)));

  function saveDraft(fork: boolean): void {
    if (!draft || store.get().busy) return;
    // Fill the missing area path field and pause so the user sees the notice before saving.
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
    // A fresh draft for a project on the collection default is saved as a new pinned profile, never overwriting the default.
    if (fresh && store.get().snapshot?.profile_source === 'collection_default') saveDraft(true);
    else if (users() > 1) setAskShared(true);
    else saveDraft(false);
  }

  const note = (kind: 'error' | 'info', text: string): void => setMessage({ kind, text });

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

  const saved = savedLine(opts.savedInfo?.());
  const notice = profileNotice(snap);
  const others = (() => {
    if (!snap?.profile) return null;
    const self = activeProject(snap.settings)?.id;
    const ids = projectsUsing(snap, snap.profile.id).filter((id) => id !== self);
    return ids.length === 0 ? null : nameList(projectNames(snap.settings, ids), ids.length);
  })();
  // The name field below already says which profile is in use.
  const repeatsName = notice?.kind === 'shared' && !!draft && !renamed;
  const noticeText = !others
    ? repeatsName
      ? null
      : (notice?.text ?? null)
    : notice?.kind === 'shared'
      ? `Uses profile "${snap?.profile?.name ?? ''}", shared with ${others}.`
      : notice
        ? `${notice.text} Shared with ${others}.`
        : `Shared with ${others}.`;
  const unknownProcess = notice?.kind === 'unknown_process' ? notice : null;
  const useDefault = (): void => {
    if (unknownProcess) void keepCollectionDefault(unknownProcess.templateId, unknownProcess.profileId);
  };
  const keepDefault = unknownProcess && <Button onClick={useDefault}>Use collection default</Button>;
  const n = users();
  // Show in the extension only; the desktop setup dialog has no room for the drawing.
  const firstSetup = host.mode === 'extension' && !draft && !snap?.profile;
  const sharedName = snap?.profile?.name ?? '';

  if (review)
    return (
      <DetectReview
        review={review.found}
        // From the guide, back to the draft it was opened from.
        onBack={() => leaveReview(() => !draft && left && restore(left))}
        onApply={(picked) => leaveReview(() => take(review.of, applyReview(review.found, picked)))}
      />
    );

  return (
    <DialogBody>
      <DialogTitle>
        {firstSetup && <Illustration name="map" />}
        {draft ? 'Profile' : 'Set up the process profile'}
      </DialogTitle>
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
                noteName(parsed.profile.name);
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
              {`"${sharedName}" is used by ${n} projects. Update it for all ${n} projects, or save a copy for this project only?`}
            </MessageBarBody>
          </MessageBar>
        )}
      </DialogContent>
      <DialogActions>
        {draft && askShared && n > 1 ? (
          <>
            <Button onClick={() => setAskShared(false)}>Back</Button>
            <Button disabled={busy} onClick={() => saveDraft(true)}>
              Save a copy for this project
            </Button>
            <Button appearance="primary" ref={mainBtn} disabled={busy} onClick={() => saveDraft(false)}>
              {`Update for all ${n} projects`}
            </Button>
          </>
        ) : (
          <>
            {draft && !unknownProcess && <Button onClick={toGuide}>Detect or pick a preset…</Button>}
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

export function ProfileDialog({ store, opts, onClose }: { store: Store; opts: ProfileOptions; onClose: () => void }) {
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d) && onClose()}>
      <DialogSurface className="profile-dialog">
        <ProfileView store={store} opts={opts} close={onClose} />
      </DialogSurface>
    </Dialog>
  );
}
