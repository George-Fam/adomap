import type { AppError } from '../../api/generated/AppError';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { Settings } from '../../api/generated/Settings';
import { activeProject, EMPTY_OVERLAY, profileNotice, projectsUsing, withProcessDefault } from '../../domain/settings';
import { projectNames } from '../../domain/projects';
import type { Store } from '../../state/store';
import { banner, button, h } from '../shared/dom';
import '../../styles/profile.css';
import { customNames, type CustomNames, type Target } from './detectionNotes';
import * as edit from './profileEdit';
import { mergeDetected, mergeLine } from './profileMerge';
import { nameList, renderProfilesList, type ArmedDelete } from './profileList';
import { jumpToTarget, renderGuide, renderNotesPanel } from './profileNotesPanel';
import { renderEditorSections } from './profileSections';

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

/** Opens the profile dialog: guide when there is no profile, editor otherwise. */
export function openProfile(store: Store, opts: ProfileOptions = {}): void {
  let draft: Profile | null = opts.guide ? null : (store.get().snapshot?.profile ?? null);
  /** The active project's overlay: the area path and WIQL filter are edited here, saved with the profile. */
  let overlay: ProjectOverlay = activeProject(store.get().snapshot?.settings)?.overlay ?? EMPTY_OVERLAY;
  let notes: DetectionNote[] = [];
  /** The preset the last detection found closest, for the summary line. */
  let closestPreset: string | null = null;
  /** The project's custom text fields from the last detection: blocked reason suggestions. */
  let customText: string[] = [];
  /** The project's custom states and types from the last detection: blocked and external suggestions. */
  let custom: CustomNames = { states: [], types: [] };
  /** What the last detection kept of the profile and added to it, and what it changed against it. */
  let merged: { line: string | null; notes: string[] } | null = null;
  /**
   * The profile "Detect or preset…" left (the draft then): a detection merges into it, so the
   * settings set by hand stay. A preset or an import replaces it.
   */
  let left: Profile | null = null;
  let presets: Profile[] | null = null;
  let message: { kind: 'error' | 'info'; text: string } | null = null;
  let ioText = '';
  /** View state kept across re-renders: folded sections and whether categories show per type. */
  const ui = { advanced: false, io: false, profiles: false, perType: false, details: false };
  /** Warnings of the detection notes opened with Review (by index), and the notes panel drawn. */
  const openNotes = new Set<number>();
  let notesPanel: HTMLElement | null = null;
  /** Saving over a profile other projects use: ask whether to change it for all or fork it. */
  let askShared = false;
  /** The draft was detected, picked from the presets or imported, not edited from the saved one. */
  let fresh = false;
  /** The "Confirm delete" button shown in the profiles fold, and how to put "Delete" back. */
  let armed: ArmedDelete | null = null;

  const dlg = h('dialog', { class: 'dialog wide', 'aria-labelledby': 'profile-title' });
  const body = h('div', { class: 'form' });
  dlg.append(body);
  // Any click but on the shown "Confirm delete" cancels it (a render does too).
  dlg.addEventListener(
    'click',
    (e) => {
      if (armed && !(e.target instanceof Node && armed.confirm.contains(e.target))) armed.disarm();
    },
    true,
  );

  const P = (): Profile => draft as Profile;
  const apply = (next: Profile): void => {
    draft = next;
    message = null;
    askShared = false;
  };
  const note = (kind: 'error' | 'info', text: string): void => {
    message = { kind, text };
    render();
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
    const after = store.get().snapshot?.profile ?? null;
    // The project now follows another profile: edit that one.
    if (ok && after?.id !== saved?.id && !unsaved) {
      draft = after;
      notes = [];
      askShared = false;
      fresh = false;
    }
    return ok;
  }

  /**
   * "Use the collection default" for a project whose process has no profile: when the process
   * is known, the collection default becomes that process's default, so the next project on
   * it reuses the profile too. While it is unknown there is nothing to record.
   */
  async function keepCollectionDefault(templateId: string, profileId: string): Promise<void> {
    if (templateId && !(await saveDefaults((s) => withProcessDefault(s, templateId, profileId)))) {
      render();
      return;
    }
    dlg.close();
    opts.onSaved?.();
  }

  /** "Use the collection default", offered while the project's process has no profile. */
  function keepDefaultButton(): HTMLElement[] {
    const n = profileNotice(store.get().snapshot);
    if (n?.kind !== 'unknown_process') return [];
    return [button('Use the collection default', () => void keepCollectionDefault(n.templateId, n.profileId))];
  }

  /** The preset, plus the states the server has and the preset lacks, when the server answers. */
  async function usePreset(p: Profile | undefined): Promise<void> {
    if (!p) return;
    const d = await store.detectQuiet();
    notes = [];
    merged = null;
    left = null;
    apply('profile' in d ? edit.addServerStates(p, d.profile) : p);
    fresh = true;
    render();
  }

  /**
   * The profile a detection merges into: the one being edited, else the one "Detect or preset…"
   * left. None (detection replaces) for a project on a profile of another process (the
   * collection default it falls back to).
   */
  function mergeBase(): Profile | null {
    if (profileNotice(store.get().snapshot)?.kind === 'unknown_process') return null;
    return draft ?? left;
  }

  async function detect(): Promise<void> {
    const base = mergeBase();
    const d = await store.detectProfile();
    if (d) {
      notes = d.notes;
      closestPreset = (d.closest_preset as string | null | undefined) ?? null;
      // Added in 0.7: a host without them suggests nothing, and keeps the fields unchecked.
      customText = (d.custom_text_fields as string[] | undefined) ?? [];
      const serverFields = (d.server_fields as string[] | undefined) ?? [];
      if (base) {
        const r = mergeDetected(base, d.profile, serverFields);
        merged = { line: mergeLine(r), notes: r.notes };
        apply(r.profile);
      } else {
        merged = null;
        apply(d.profile);
      }
      left = null;
      fresh = true;
      const loaded = await presetsForFields();
      custom = Array.isArray(loaded) ? customNames(P(), loaded) : { states: [], types: [] };
    }
    render();
  }

  async function loadPresets(): Promise<void> {
    presets = (await store.listPresets()) ?? null;
    render();
  }

  /**
   * The presets, for the area path field of a profile without one: loaded once, quietly, one load
   * at a time; a failed load is tried again next time.
   */
  let presetLoad: Promise<Profile[] | AppError> | null = null;
  function presetsForFields(): Promise<Profile[] | AppError> {
    presetLoad ??= store.presets().then((p) => {
      if (!Array.isArray(p)) presetLoad = null;
      return p;
    });
    return presetLoad;
  }

  /**
   * Gives a draft without an area path field, for a project with an area path, the field the
   * presets name (`presetAreaPathField`), with a notice; or says to set it when no preset names
   * one, or that the presets could not be read.
   */
  async function fillAreaPathField(): Promise<void> {
    const loaded = await presetsForFields();
    if (!draft || !edit.needsAreaPathField(draft, overlay.area_path)) return;
    if (!Array.isArray(loaded)) {
      message = {
        kind: 'error',
        text: `This project has an area path, but the profile names no area path field, and the presets could not be read (${loaded.message}). Set it under Fields.`,
      };
      return;
    }
    const fieldName = edit.presetAreaPathField(draft, loaded);
    if (!fieldName) {
      message = {
        kind: 'error',
        text: 'This project has an area path, but the profile names no area path field. Set it under Fields.',
      };
      return;
    }
    apply(edit.setField(draft, 'area_path', fieldName));
    message = {
      kind: 'info',
      text:
        `The profile named no area path field: it now uses ${fieldName} (see Fields). Save to keep it.` +
        (users() > 1
          ? ' The profile is shared: on Save, choose to change it for all its projects or to fork a copy for this one.'
          : ''),
    };
  }

  const jump = (t: Target): boolean => jumpToTarget(body, t, () => (ui.advanced = true));

  const buildNotesPanel = (p: Profile): HTMLElement =>
    renderNotesPanel(p, {
      notes,
      closestPreset,
      merged,
      customText,
      custom,
      openNotes,
      detailsOpen: ui.details,
      onDetailsToggle: (open) => (ui.details = open),
      getProfile: P,
      apply,
      renderKeepingFocus,
      jump,
    });

  /** Redraws the notes panel after an edit that did not re-render the dialog. */
  function syncNotes(): void {
    if (!notesPanel || !draft) return;
    const next = buildNotesPanel(draft);
    notesPanel.replaceWith(next);
    notesPanel = next;
  }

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
      askShared = false;
      void fillAreaPathField().then(renderKeepingFocus);
      return;
    }
    const snap = store.get().snapshot;
    const current = snap?.profile ?? null;
    const project = activeProject(snap?.settings);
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
      if (ok) {
        dlg.close();
        opts.onSaved?.();
      } else render();
    });
  }

  /** "Borealis and Cygnus": the other projects using the saved profile, or null for none. */
  function sharedWith(): string | null {
    const snap = store.get().snapshot;
    if (!snap?.profile) return null;
    const self = activeProject(snap.settings)?.id;
    const ids = projectsUsing(snap, snap.profile.id).filter((id) => id !== self);
    return ids.length === 0 ? null : nameList(projectNames(snap.settings, ids), ids.length);
  }

  /** The notice about the project's profile, naming the other projects that share it. */
  function noticeText(notice: ReturnType<typeof profileNotice>): string | null {
    const others = sharedWith();
    const name = store.get().snapshot?.profile?.name ?? '';
    if (!others) return notice?.text ?? null;
    if (notice?.kind === 'shared') return `Uses profile "${name}", shared with ${others}.`;
    return notice ? `${notice.text} Shared with ${others}.` : `Shared with ${others}.`;
  }

  /** Users of the project's profile, this project included. */
  const users = (): number => {
    const snap = store.get().snapshot;
    return snap?.profile ? projectsUsing(snap, snap.profile.id).length : 0;
  };

  /**
   * Re-renders after an async step (the presets loaded), keeping the focus on the control with
   * the same label (or text) if it is still there, as the user may have moved on meanwhile.
   */
  function renderKeepingFocus(): void {
    const el = document.activeElement;
    const key =
      el instanceof HTMLElement && body.contains(el) ? (el.getAttribute('aria-label') ?? el.textContent) : null;
    render();
    if (key === null) return;
    [...body.querySelectorAll<HTMLElement>('button, input, select, textarea, summary')]
      .find((c) => (c.getAttribute('aria-label') ?? c.textContent) === key)
      ?.focus();
  }

  function render(): void {
    const kids: Array<Node | null> = [
      h('h2', { id: 'profile-title' }, draft ? 'Profile' : 'Set up the process profile'),
    ];
    const saved = savedLine(opts.savedInfo?.());
    if (saved) kids.push(h('p', { class: 'muted saved-by' }, saved));
    const notice = profileNotice(store.get().snapshot);
    const text = noticeText(notice);
    if (text) kids.push(banner(notice?.kind === 'unknown_process' ? 'warning' : 'info', text));
    if (notice?.kind === 'unknown_process' && draft) {
      kids.push(
        h(
          'div',
          { class: 'row' },
          button('Detect or pick a preset…', () => {
            left = draft;
            draft = null;
            notes = [];
            askShared = false;
            render();
          }),
          ...keepDefaultButton(),
        ),
      );
    }
    const err = store.get().error;
    if (err) kids.push(banner('error', err.message));
    if (message) kids.push(banner(message.kind, message.text));
    notesPanel = draft && notes.length > 0 ? buildNotesPanel(draft) : null;
    kids.push(notesPanel);
    kids.push(
      ...(draft
        ? renderEditorSections(draft, {
            ui,
            customText,
            getProfile: P,
            apply,
            getOverlay: () => overlay,
            setOverlay: (next) => {
              overlay = next;
              message = null;
            },
            getIoText: () => ioText,
            setIoText: (t) => (ioText = t),
            onImport: (parsed) => {
              apply(parsed.profile);
              fresh = true;
              if (parsed.wiqlFilter !== null) overlay = { ...overlay, wiql_filter: parsed.wiqlFilter };
              notes = [];
              merged = null;
              left = null;
              render();
            },
            onAreaPathNeedsField: () => void fillAreaPathField().then(renderKeepingFocus),
            syncNotes,
            note,
            render,
          })
        : renderGuide({
            presets,
            keepDefaultButton,
            onDetect: () => void detect(),
            onLoadPresets: () => void loadPresets(),
            onUsePreset: (p) => void usePreset(p),
          })),
    );
    const profiles = renderProfilesList({
      store,
      open: ui.profiles,
      onToggle: (open) => (ui.profiles = open),
      setArmed: (a) => (armed = a),
      getArmed: () => armed,
      saveDefaults,
      render,
    });
    if (profiles) kids.push(profiles);
    const save = h('button', { type: 'button', class: 'primary' }, 'Save profile');
    save.disabled = !draft || store.get().busy;
    save.addEventListener('click', () => {
      if (!draft) return;
      // A new draft for a project on the collection default is for that project's process: saved
      // as a new profile, pinned on the project, never over the collection default. A profile
      // other projects use: ask first. Otherwise the project's profile is replaced, as before:
      // a detected, preset or imported draft takes its id.
      if (fresh && store.get().snapshot?.profile_source === 'collection_default') saveDraft(true);
      else if (users() > 1) {
        askShared = true;
        render();
      } else saveDraft(false);
    });
    const actions = h('div', { class: 'actions' });
    const name = store.get().snapshot?.profile?.name ?? '';
    const n = users();
    if (draft && askShared && n > 1) {
      const fork = button('Fork a copy for this project', () => saveShared(true));
      const all = button(`Change it for all ${n} projects`, () => saveShared(false), 'primary');
      const saveShared = (asFork: boolean): void => {
        if (store.get().busy) return;
        fork.disabled = all.disabled = true;
        saveDraft(asFork);
      };
      fork.disabled = all.disabled = store.get().busy;
      kids.push(
        h(
          'div',
          { class: 'stack', role: 'group', 'aria-label': 'Shared profile' },
          banner(
            'warning',
            `"${name}" is used by ${n} projects. Change it for all ${n} projects, or fork a copy for this project only?`,
          ),
          h(
            'div',
            { class: 'actions' },
            button('Back', () => {
              askShared = false;
              render();
            }),
            fork,
            all,
          ),
        ),
      );
      body.replaceChildren(...kids.filter((k): k is Node => k !== null));
      return;
    }
    if (draft && notice?.kind !== 'unknown_process') {
      // Back to "Detect process" / "Load preset" (offered above with the notice of an unknown
      // process). The saved profile stays until a new one is saved.
      actions.append(
        button('Detect or preset…', () => {
          left = draft;
          draft = null;
          notes = [];
          render();
        }),
      );
    }
    actions.append(
      button('Close', () => dlg.close()),
      save,
    );
    kids.push(actions);
    body.replaceChildren(...kids.filter((k): k is Node => k !== null));
  }

  dlg.addEventListener('close', () => dlg.remove());
  store.clearError();
  document.body.append(dlg);
  render();
  dlg.showModal();
  if (opts.detect) void detect();
}
