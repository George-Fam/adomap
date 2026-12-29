import {
  Accordion,
  Button,
  Dialog,
  DialogActions,
  DialogBody,
  DialogContent,
  DialogSurface,
  DialogTitle,
  Link,
  MessageBar,
  MessageBarActions,
  MessageBarBody,
  Spinner,
  Text,
  type AccordionToggleData,
} from '@fluentui/react-components';
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { exactText } from '../../domain/dates';
import type { AppError } from '../../api/generated/AppError';
import type { Detection } from '../../api/generated/Detection';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { SaveScope } from '../../api/generated/SaveScope';
import { activeProject, EMPTY_OVERLAY, profileNotice } from '../../domain/settings';
import { canRefreshByItself } from '../../domain/signIn';
import type { Store } from '../../state/store';
import { useAppState, useHost } from '../app/hooks';
import { plural } from '../shared/format';
import { Illustration } from '../shared/illustration';
import { closesOn } from '../settings/dialog';
import '../../styles/profile.css';
import { customNames, type CustomNames, type Target as NoteTarget } from './detectionNotes';
import { applyReview, reviewDetected, type Review } from './detectAgain';
import { DetectReview, NO_CHANGES } from './detectReview';
import { profileDifferences } from './profileDiff';
import * as edit from './profileEdit';
import { ProfilesList } from './profileList';
import { Guide, jumpToTarget, NotesPanel } from './profileNotesPanel';
import { hidesEverything, leftWithoutLevels, levelView } from './projectLevels';
import { EditorSections, sectionItem } from './profileSections';
import {
  afterSave,
  canMove,
  changedSettings,
  firstSetupTargets,
  moveDraft,
  profileTargets,
  saveRequest,
  shortName,
  namesOf,
  shownDraft,
  targetsWithDrafts,
  unsavedElsewhere,
  withDetected,
  withoutFound,
  withoutTeamHidden,
  withTeamHidden,
  type EarlierVersion,
  type Editing,
} from './profileTarget';
import { afterWait, isEmpty, NOTHING, placeChange, placeOf, saveAll, type Waited } from './saving';
import { ScopeChoice, UseProcessProfile } from './scopeChoice';

export interface SavedInfo {
  saved_by: string;
  saved_at: number;
}

export interface ProfileOptions {
  onSaved?: () => void;
  savedInfo?: () => SavedInfo | null;
  guide?: boolean;
  detect?: boolean;
  // Shown at the top when the dialog opens.
  notice?: string | null;
}

export function savedLine(info: Partial<SavedInfo> | null | undefined): string | null {
  if (!info?.saved_by || info.saved_at === undefined || !Number.isFinite(info.saved_at)) return null;
  return `Last saved by ${shortName(info.saved_by)} on ${exactText(new Date(info.saved_at * 1000))}`;
}

interface Detected {
  scope: SaveScope;
  notes: DetectionNote[];
  // Types of the levels that the team hides.
  teamHidden: string[];
  closestPreset: string | null;
  // The draft without the letters that are being typed: a note must not move the field.
  base: Profile;
}

interface Message {
  kind: 'error' | 'info';
  text: string;
  // A loaded version: what it changes, and how to go back to the draft before.
  changes?: string[];
  undo?: () => void;
}

function loadedText(v: EarlierVersion, project: string): string {
  if (v.formerOwn) return `Loaded the profile that ${project} had before it used the process profile.`;
  const by = v.saved_by ? ` (by ${shortName(v.saved_by)})` : '';
  return v.saved_at === undefined || !Number.isFinite(v.saved_at)
    ? 'Loaded the previous version.'
    : `Loaded the version from ${exactText(new Date(v.saved_at * 1000))}${by}.`;
}

interface ViewProps {
  store: Store;
  opts: ProfileOptions;
  // Nothing can be edited meanwhile, and the dialog stays open: a refused save keeps the changes.
  saving: boolean;
  setSaving: (on: boolean) => void;
  close: () => void;
  // Without a save.
  leave: () => void;
}

function ProfileView({ store, opts, saving, setSaving, close, leave }: ViewProps) {
  const host = useHost();
  const snap = useAppState((s) => s.snapshot);
  const busy = useAppState((s) => s.busy);
  const err = useAppState((s) => s.error);
  const project = activeProject(snap?.settings);
  const [editing, setEditing] = useState<Editing>({ scope: 'project', drafts: {}, overlay: null });
  const { scope, drafts } = editing;
  const targets = firstSetupTargets(snap, targetsWithDrafts(profileTargets(snap), drafts), editing);
  // The draft for the project came from a preset or an import.
  const [projectOnly, setProjectOnly] = useState(false);
  const target = targets.find((t) => t.scope === scope);
  const draft = shownDraft(target, drafts);
  const [guide, setGuide] = useState(!!opts.guide);
  const savedOverlay = project?.overlay ?? EMPTY_OVERLAY;
  const overlay = editing.overlay ?? savedOverlay;
  const setOverlay = (next: ProjectOverlay): void => {
    setEditing((e) => ({ ...e, overlay: changedSettings(next, savedOverlay) }));
  };
  const [detected, setDetected] = useState<Detected | null>(null);
  const [customText, setCustomText] = useState<string[]>([]);
  const [custom, setCustom] = useState<CustomNames>({ states: [], types: [] });
  const [review, setReview] = useState<{ of: Detection; found: Review; scope: SaveScope } | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [presets, setPresets] = useState<Profile[] | null>(null);
  const [message, setMessage] = useState<Message | null>(opts.notice ? { kind: 'info', text: opts.notice } : null);
  const [ioText, setIoText] = useState('');
  const [open, setOpen] = useState<string[]>([]);
  const [ui, setUiState] = useState({ perType: false, details: false });
  const [openNotes, setOpenNotes] = useState<ReadonlySet<number>>(() => new Set());
  // The desktop app can find while the dialog is open that the project moved.
  const [known, setKnown] = useState({ snap, moves: 0 });
  if (snap !== known.snap) {
    const { change, left, text } = afterWait(known.snap, snap, editing);
    setKnown({ snap, moves: known.moves + (change ? 1 : 0) });
    if (change) {
      setEditing(left);
      setDetected(null);
      setReview(null);
      setLeaving(false);
      if (!left.drafts.project) setProjectOnly(false);
      setMessage({ kind: 'info', text });
    }
  }
  const title = useRef<HTMLHeadingElement>(null);
  const leaveBtn = useRef<HTMLButtonElement>(null);
  const previousLink = useRef<HTMLButtonElement>(null);
  const undoBtn = useRef<HTMLButtonElement>(null);
  // Where the focus goes when its button goes away. The title otherwise.
  const focusNext = useRef<RefObject<HTMLElement | null> | null>(null);
  // The button that had the focus can be gone after its own action. Never on to the save button:
  // pressing Enter once more would save.
  useLayoutEffect(() => {
    if (document.activeElement === null || document.activeElement === document.body)
      (focusNext.current?.current ?? title.current)?.focus();
    focusNext.current = null;
  });
  const body = useRef<HTMLDivElement>(null);
  // Fluent drops the attribute as a prop.
  useLayoutEffect(() => {
    if (body.current) body.current.inert = saving;
  }, [saving]);
  const latest = useRef({ draft, overlay, scope });
  useLayoutEffect(() => {
    latest.current = { draft, overlay, scope };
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
  const choose = (next: SaveScope): void => setEditing((e) => ({ ...e, scope: next }));
  const setNotesBase = (at: SaveScope, base: Profile): void =>
    setDetected((d) => (d?.scope === at ? { ...d, base } : d));
  const put = (at: SaveScope, next: Profile): void => {
    // Without any saved profile there is one draft, and the choice says whom it is for.
    const one = !store.get().snapshot?.profile;
    setEditing((e) => ({ ...e, drafts: one ? { [at]: next } : { ...e.drafts, [at]: next } }));
    setNotesBase(at, next);
    setMessage(null);
  };
  const apply = (next: Profile, live = false): void => {
    if (!live) return put(scope, next);
    setEditing((e) => ({ ...e, drafts: { ...e.drafts, [scope]: next } }));
    setMessage(null);
  };

  // A preset or an import is not what this process is, so it is for this project only.
  function putForProject(next: Profile, what: string): void {
    setOpenNotes(new Set());
    setDetected(null);
    setGuide(false);
    // It replaces the project's draft, and without any saved profile the only one.
    setEditing((e) => {
      const kept = e.found?.scope !== 'project' && !!snap?.profile;
      return { ...(kept ? withoutTeamHidden : withoutFound)(e, savedOverlay), scope: 'project' };
    });
    setProjectOnly(true);
    put('project', next);
    setMessage({ kind: 'info', text: `${what} for ${project?.name ?? 'this project'} only. Nothing is saved yet.` });
  }

  // For every answer that the dialog waits for. Null: it is closed, or the answer is for another project or process.
  async function still<T>(work: () => Promise<T>): Promise<{ value: T } | null> {
    const start = placeOf(store.get().snapshot);
    const value = await work();
    return alive.current && !placeChange(start, placeOf(store.get().snapshot)) ? { value } : null;
  }

  async function applyPreset(p: Profile | undefined): Promise<void> {
    if (!p) return;
    const got = await still(() => store.detectQuiet());
    if (!got) return;
    const d = got.value;
    putForProject('profile' in d ? edit.addServerStates(p, d.profile) : p, `Loaded the preset "${p.name}"`);
  }

  function presetsForFields(): Promise<Profile[] | AppError> {
    presetLoad.current ??= store.presets().then((p) => {
      if (!Array.isArray(p)) presetLoad.current = null;
      return p;
    });
    return presetLoad.current;
  }

  // Do not compare with a profile from another process; replace it instead.
  const notice = profileNotice(snap);
  const comparable = !!snap?.profile && notice?.kind !== 'unknown_process';

  async function detect(): Promise<void> {
    const base = comparable ? draft : null;
    const d = (await still(() => store.detectProfile()))?.value;
    if (!d) return;
    // While the process has no profile, the first detection is for it.
    const process = profileTargets(store.get().snapshot).find((t) => t.scope === 'process');
    const at = base || process?.start ? scope : 'process';
    if (!base) return take(d, d.profile, at);
    const found = reviewDetected(d, base, store.get().snapshot?.data?.items);
    if (found.lines.length > 0) return setReview({ of: d, found, scope: at });
    take(d, applyReview(found, new Set()), at);
    setMessage({ kind: 'info', text: NO_CHANGES });
  }

  function take(d: Detection, next: Profile, at: SaveScope): void {
    setOpenNotes(new Set());
    setDetected({
      scope: at,
      notes: d.notes,
      teamHidden: d.team_hidden_types ?? [],
      closestPreset: (d.closest_preset as string | null | undefined) ?? null,
      base: next,
    });
    // Older hosts omit custom_text_fields.
    setCustomText((d.custom_text_fields as string[] | undefined) ?? []);
    setGuide(false);
    // As it came, without a comparison: a new profile.
    const first = at === 'process' && next === d.profile;
    if (first) {
      const now = store.get().snapshot;
      const saved = activeProject(now?.settings)?.overlay ?? EMPTY_OVERLAY;
      // A project with a profile of its own does not use this one, unless the person takes it for the project.
      const uses = !now?.profile || now.profile_role === 'fallback';
      setEditing((e) => {
        const found = withDetected(withoutTeamHidden(e, saved), next, !now?.profile);
        return uses ? withTeamHidden(found, saved, d.team_hidden_types ?? []) : found;
      });
    } else choose(at);
    if (at === 'project' || !snap?.profile) setProjectOnly(false);
    put(at, next);
    void still(presetsForFields).then((got) => {
      if (got) setCustom(Array.isArray(got.value) ? customNames(next, got.value) : { states: [], types: [] });
    });
  }

  // Into the dialog only: a save makes it the version in use.
  function loadPrevious(v: EarlierVersion): void {
    const before = editing;
    const notes = detected;
    const lines = draft ? profileDifferences(draft, v.profile) : [];
    const n = plural(lines.length, 'setting changes', 'settings change');
    setDetected(null);
    if (editing.found?.scope === scope) setEditing((e) => withoutFound(e, savedOverlay));
    put(scope, v.profile);
    focusNext.current = undoBtn;
    setMessage({
      kind: 'info',
      text: `${loadedText(v, project?.name ?? '')} ${lines.length > 0 ? n : 'No settings change'} back. Nothing is saved yet.`,
      changes: lines.map((d) => `${d.what}: ${d.b} (now ${d.a})`),
      undo: () => {
        focusNext.current = previousLink;
        setEditing((e) => ({
          ...e,
          drafts: { ...e.drafts, [scope]: before.drafts[scope] },
          overlay: before.overlay,
          found: before.found,
        }));
        setDetected(notes);
        setMessage(null);
      },
    });
  }

  async function loadPresets(): Promise<void> {
    const all = await store.listPresets();
    if (alive.current) setPresets(all ?? null);
  }

  async function fillAreaPathField(): Promise<void> {
    const got = await still(presetsForFields);
    if (!got) return;
    const all = got.value;
    const { draft: d, overlay: o, scope: now } = latest.current;
    // The person chose another target while the presets loaded: `d` is the draft of that one.
    if (now !== scope) return;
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
    setMessage({ kind: 'info', text: `Area path field set to ${field} (under Fields). Save to keep it.` });
  }

  const jump = (t: NoteTarget): boolean =>
    !!body.current && jumpToTarget(body.current, t, (section) => flushSync(() => openItem(sectionItem(section), true)));

  function pick(next: SaveScope): void {
    if (!snap?.profile && draft) move(scope, next);
    choose(next);
    setMessage(null);
    store.clearError();
  }

  function move(from: SaveScope, to: SaveScope): void {
    const types = detected?.scope === from ? detected.teamHidden : [];
    setEditing((e) => {
      const next = moveDraft(e, from, to);
      // Already done, unless the project has a profile of its own.
      return to === 'project' && !next.found?.hidden ? withTeamHidden(next, savedOverlay, types) : next;
    });
    setDetected((d) => (d?.scope === from ? { ...d, scope: to } : d));
  }

  const request = guide ? null : saveRequest(snap, targets, editing);
  // Their settings can hide all that this profile still shows.
  const without = snap && request?.profile ? leftWithoutLevels(snap, request.profile, request.scope) : [];
  // Without a new profile, the project keeps the one it uses.
  const settingsOnly = !!request && !request.profile;
  const settingsHint = `Only the project settings of ${project?.name ?? 'this project'} change. Its profile stays the same.`;
  const choices = targets.map((t) => (settingsOnly && t.scope === 'project' ? { ...t, hint: settingsHint } : t));

  // Closes the dialog, unless it still holds changes.
  function done(saved: SaveScope, { left, text }: Waited): void {
    if (isEmpty(left)) close();
    else {
      setEditing(left);
      setDetected((d) => (d?.scope === saved ? null : d));
      const short = targets.find((t) => t.scope === left.scope)?.short ?? '';
      const lines = ['Saved.', text, `Your changes for ${short} are not saved yet.`];
      setMessage({ kind: 'info', text: lines.filter(Boolean).join(' ') });
      // The save button now saves for another target.
      title.current?.focus();
    }
    opts.onSaved?.();
  }

  async function save(): Promise<void> {
    if (!request || !draft || saving || store.get().busy) return;
    if (hidesEverything(snap, request)) {
      const name = project?.name ?? 'This project';
      setMessage({
        kind: 'error',
        text: `Not saved: ${name} must show at least one level. Under Levels, clear Hide in ${name} for a level with types. Under Types, clear Hidden for these types.`,
      });
      body.current?.scrollTo({ top: 0 });
      return;
    }
    // Fill the missing area path field and pause so the user sees the notice before saving.
    const area = (request.overlay ?? savedOverlay).area_path;
    if (edit.needsAreaPathField(request.profile ?? draft, area)) return fillAreaPathField();
    setSaving(true);
    const host = {
      snapshot: () => store.get().snapshot,
      saveOverlay: store.saveOverlay,
      saveProfile: store.saveProfile,
    };
    const r = await saveAll(host, targets, editing, request);
    setSaving(false);
    if (!alive.current) return;
    if (r.ok) return done(scope, r);
    // The store has read the profiles again.
    setEditing(r.left);
    const name = project?.name ?? 'this project';
    if (r.change && isEmpty(r.left)) {
      const saved = `${r.settings ? ' The project settings are saved.' : ''}${r.first ? ' The detected profile was saved before that.' : ''}`;
      setMessage({ kind: 'info', text: `${r.text}${saved}` });
    } else if (r.settings || r.first) {
      const kept = r.first
        ? `${r.settings ? 'The project settings and the process profile are saved' : 'The process profile is saved'}, but your changes for ${name} are not.`
        : 'The project settings are saved, but the profile is not.';
      setMessage({ kind: 'error', text: `${r.text} ${kept} ${store.get().error?.message ?? ''}`.trim() });
    } else return;
    store.clearError();
    opts.onSaved?.();
  }

  async function leaveOwnProfile(): Promise<void> {
    const start = store.get().snapshot;
    const s = start?.settings;
    if (!s || store.get().busy) return;
    const projects = s.projects.map((p) => (p.id === project?.id ? { ...p, profile_id: null } : p));
    setSaving(true);
    const ok = await store.saveSettings({ settings: { ...s, projects }, token: '' });
    setSaving(false);
    if (!ok || !alive.current) return;
    setLeaving(false);
    const rest = afterSave(targets, { ...editing, scope: 'project' }, editing.overlay) ?? NOTHING;
    done('project', afterWait(start, store.get().snapshot, rest));
  }

  // Until it is known, the dialog says "The process".
  const template = project?.process_template_id;
  useEffect(() => {
    if (template) void store.learnProcessName();
  }, [store, template]);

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

  if (review)
    return (
      <DetectReview
        review={review.found}
        onBack={() => setReview(null)}
        onApply={(picked) => {
          setReview(null);
          take(review.of, applyReview(review.found, picked), review.scope);
        }}
      />
    );

  const process = targets.find((t) => t.scope === 'process');
  // The rules can take the project back only from a profile that it is pinned to.
  const canLeave = snap?.profile_role === 'own' && !!project?.profile_id && !!project.process_template_id;
  const processNow = canLeave && process?.saved ? process.start : null;
  const differences = snap?.profile && processNow ? profileDifferences(snap.profile, processNow) : [];
  if (leaving && project && processNow)
    return (
      <UseProcessProfile
        project={project.name}
        differences={differences}
        unsaved={unsavedElsewhere(targets, { scope: 'process', drafts, overlay: null }).some(
          (t) => t.scope === 'project',
        )}
        busy={busy}
        error={err?.message ?? null}
        onKeep={() => {
          focusNext.current = leaveBtn;
          setLeaving(false);
        }}
        onUse={() => void leaveOwnProfile()}
      />
    );

  const editable = !guide && draft;
  // The process has no profile yet.
  const empty = !guide && !draft && !!snap?.profile;
  const chosen = editable || empty;
  // Show in the extension only; the desktop setup dialog has no room for the drawing.
  const firstSetup = host.mode === 'extension' && !editable && !snap?.profile;
  // A profile from before shared profiles is in no list; the host tells who saved it.
  const legacy = snap?.profile_role === 'own' && scope === 'project' ? opts.savedInfo?.() : null;
  const saved = editable ? savedLine(target?.saved?.current ?? legacy) : null;
  const previous = editable && !message?.undo ? (target?.previous ?? null) : null;
  const waiting = unsavedElsewhere(targets, editing)[0];
  const movable =
    !!waiting &&
    !!target &&
    canMove(targets, editing, waiting, target) &&
    !(projectOnly && waiting.scope === 'project');
  const leaves = waiting?.scope === 'shared' && !waiting.gone && scope === 'project';

  return (
    <DialogBody>
      <DialogTitle ref={title} tabIndex={-1}>
        {firstSetup && <Illustration name="map" />}
        {chosen ? 'Profile' : 'Set up the process profile'}
      </DialogTitle>
      <DialogContent className="settings-form profile-form" ref={body}>
        {notice?.kind === 'unknown_process' && (
          <MessageBar intent="warning" layout="multiline">
            <MessageBarBody>{notice.text}</MessageBarBody>
          </MessageBar>
        )}
        {chosen && (
          <ScopeChoice targets={choices} scope={scope} projectOnly={projectOnly && !snap?.profile} onPick={pick} />
        )}
        {snap && without.length > 0 && (
          <MessageBar key={without.join()} intent="warning" layout="multiline">
            <MessageBarBody>
              {`${namesOf(without, snap)} would show no levels after this save, because ${without.length === 1 ? 'its' : 'their'} own settings hide the rest.`}
            </MessageBarBody>
          </MessageBar>
        )}
        {(saved || previous) && (
          <div className="settings-row">
            {saved && (
              <Text size={200} className="settings-hint">
                {saved}
              </Text>
            )}
            {previous && (
              <Link as="button" ref={previousLink} onClick={() => loadPrevious(previous)}>
                Load previous version
              </Link>
            )}
          </div>
        )}
        {editable && scope === 'project' && processNow && (
          <MessageBar intent="info" layout="multiline">
            <MessageBarBody>
              {`${project?.name ?? ''} has its own profile. ${
                differences.length > 0
                  ? `${plural(differences.length, 'setting differs', 'settings differ')} from the process profile.`
                  : 'Its settings match the process profile.'
              }`}
            </MessageBarBody>
            <MessageBarActions>
              <Button ref={leaveBtn} onClick={() => setLeaving(true)}>
                Use process profile…
              </Button>
            </MessageBarActions>
          </MessageBar>
        )}
        {chosen && waiting && (
          <MessageBar intent="info" layout="multiline">
            <MessageBarBody>
              {`Your changes for ${waiting.short} are not saved yet. Closing this dialog discards them.`}
              {leaves &&
                ` Save them first: saving for ${target?.short ?? ''} removes ${target?.short ?? ''} from this group.`}
            </MessageBarBody>
            {movable && (
              <MessageBarActions>
                <Button onClick={() => move(waiting.scope, scope)}>{`Use them for ${target?.short ?? ''}`}</Button>
              </MessageBarActions>
            )}
          </MessageBar>
        )}
        {err && !saving && (
          // Fluent announces a message when it appears, so another text is another message.
          <MessageBar key={err.message} intent="error">
            <MessageBarBody>
              {target?.gone
                ? `Your changes were not saved, because ${project?.name ?? ''} no longer shares this profile.`
                : err.message}
            </MessageBarBody>
          </MessageBar>
        )}
        {message && (
          <MessageBar key={message.text} intent={message.kind} layout={message.undo ? 'multiline' : 'auto'}>
            <MessageBarBody>
              {message.text}
              {message.changes && message.changes.length > 0 && (
                <ul className="profile-changes">
                  {message.changes.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
            </MessageBarBody>
            {message.undo && (
              <MessageBarActions>
                <Button ref={undoBtn} onClick={message.undo}>
                  Undo
                </Button>
              </MessageBarActions>
            )}
          </MessageBar>
        )}
        {editable && detected?.scope === scope && detected.notes.length > 0 && (
          <NotesPanel
            p={detected.base}
            draft={draft}
            notes={detected.notes}
            closestPreset={detected.closestPreset}
            customText={customText}
            custom={custom}
            apply={apply}
            jump={jump}
            project={project?.name ?? ''}
            hiddenLevels={draft.levels
              .filter((l) => l.types.some((t) => editing.found?.hidden?.includes(t)))
              .filter((l) => levelView(l, draft, overlay) === 'hidden')
              .map((l) => l.name)}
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
        {empty && (
          <div>
            <Button appearance="primary" disabledFocusable={busy} onClick={() => void detect()}>
              Detect process
            </Button>
          </div>
        )}
        {!chosen && (
          <Guide
            presets={presets}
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
          {editable && (
            <EditorSections
              // The fields keep what is being typed: another target starts afresh.
              key={`${scope}${known.moves}`}
              p={draft}
              apply={apply}
              ui={ui}
              setUi={setUi}
              customText={customText}
              onCommit={() => latest.current.draft && setNotesBase(scope, latest.current.draft)}
              project={project?.name ?? 'this project'}
              overlay={overlay}
              used={scope !== 'process' || (snap?.profile_role !== 'own' && snap?.profile_role !== 'shared')}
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
                if (parsed.wiqlFilter !== null) setOverlay({ ...overlay, wiql_filter: parsed.wiqlFilter });
                putForProject(parsed.profile, 'Imported');
              }}
              note={(kind, text) => setMessage({ kind, text })}
            />
          )}
          <ProfilesList store={store} />
        </Accordion>
      </DialogContent>
      <DialogActions>
        {editable &&
          (comparable ? (
            <Button disabledFocusable={busy || target?.gone} onClick={() => void detect()}>
              Detect again…
            </Button>
          ) : (
            <Button disabledFocusable={saving} onClick={() => setGuide(true)}>
              Detect or pick a preset…
            </Button>
          ))}
        <Button disabledFocusable={saving} onClick={leave}>
          Close
        </Button>
        <Button
          appearance="primary"
          icon={saving ? <Spinner size="tiny" /> : undefined}
          disabledFocusable={!request || busy || saving}
          onClick={() => void save()}
        >
          {chosen && target ? target.button : 'Save'}
        </Button>
        <span className="sr-only" role="status">
          {saving ? 'Saving…' : ''}
        </span>
      </DialogActions>
    </DialogBody>
  );
}

export function ProfileDialog({ store, opts, onClose }: { store: Store; opts: ProfileOptions; onClose: () => void }) {
  const [saving, setSaving] = useState(false);
  const [start] = useState(() => store.get().snapshot);
  // The data of the old process is gone after a move, and nobody else asks for the new one.
  const leave = (): void => {
    onClose();
    const { snapshot: now, busy } = store.get();
    const moved = placeChange(placeOf(start), placeOf(now)) !== null;
    if (moved && now?.profile && !now.data && !busy && canRefreshByItself(now)) opts.onSaved?.();
  };
  return (
    <Dialog open modalType="modal" onOpenChange={(_, d) => closesOn(d, saving) && leave()}>
      <DialogSurface className="profile-dialog">
        <ProfileView store={store} opts={opts} saving={saving} setSaving={setSaving} close={onClose} leave={leave} />
      </DialogSurface>
    </Dialog>
  );
}
