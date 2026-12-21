import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { CustomNames, Target } from './detectionNotes';
import type * as edit from './profileEdit';
import { jumpToTarget as jumpInForm, renderGuide, renderNotesPanel } from './profileNotesPanel';
import { renderEditorSections, type EditorUiState } from './profileSections';

/*
 * Transition only: the editor sections, the detection notes and the guide not converted to React
 * yet, drawn by their imperative code inside the React Profile dialog, with the props of the
 * React components that replace them.
 */

type Apply = (next: Profile, live?: boolean) => void;

/** The accordion item a part of the editor is in. */
export function sectionItem(section: Target['section']): string {
  return section === 'links' || section === 'fields' ? 'advanced' : section;
}

/** Drawn by the sections (`renderEditorSections`), with the name field first. */
export function ProfileName(_: { p: Profile; apply: Apply }) {
  return null;
}

/** Scrolls to the part of the editor `t` names and marks it; false when it is not on the page. */
export function jumpToTarget(body: HTMLElement, t: Target, open: (section: Target['section']) => void): boolean {
  open(t.section);
  return jumpInForm(body, t, () => undefined);
}

/** Draws `draw` into an element React leaves empty, again whenever `deps` change. */
function useDrawn(draw: (host: HTMLElement) => void, deps: readonly unknown[]) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (ref.current) draw(ref.current);
    // `draw` is a new function on every render: only `deps` draw again.
  }, deps);
  return ref;
}

export function EditorSections(props: {
  p: Profile;
  apply: Apply;
  ui: { perType: boolean };
  setUi: (key: 'perType', on: boolean) => void;
  customText: readonly string[];
  onCommit: () => void;
  overlay: ProjectOverlay;
  setOverlay: (next: ProjectOverlay) => void;
  onAreaPathChange: () => void;
  ioText: string;
  setIoText: (text: string) => void;
  onImport: (parsed: ReturnType<typeof edit.parseProfile>) => void;
  note: (kind: 'error' | 'info', text: string) => void;
}) {
  const latest = useRef(props);
  latest.current = props;
  /** The draft, overlay and JSON text as the form set them last, read back by the form at once. */
  const cur = useRef({ p: props.p, overlay: props.overlay, io: props.ioText });
  /** The draft the form's own keystrokes gave: drawn already. */
  const typed = useRef<Profile | null>(null);
  const [round, setRound] = useState(0);
  const ui = useRef<EditorUiState>({ advanced: false, io: false, perType: props.ui.perType });
  const ref = useDrawn(
    (host) => {
      if (typed.current === props.p) return;
      cur.current = { p: props.p, overlay: props.overlay, io: props.ioText };
      host.replaceChildren(
        ...renderEditorSections(props.p, {
          ui: ui.current,
          customText: props.customText,
          getProfile: () => cur.current.p,
          apply: (next) => {
            cur.current.p = next;
            typed.current = next;
            latest.current.apply(next, true);
          },
          getOverlay: () => cur.current.overlay,
          setOverlay: (next) => {
            cur.current.overlay = next;
            latest.current.setOverlay(next);
          },
          getIoText: () => cur.current.io,
          setIoText: (text) => {
            cur.current.io = text;
            latest.current.setIoText(text);
          },
          onImport: (parsed) => latest.current.onImport(parsed),
          onAreaPathNeedsField: () => latest.current.onAreaPathChange(),
          syncNotes: () => latest.current.onCommit(),
          note: (kind, text) => latest.current.note(kind, text),
          render: () => {
            typed.current = null;
            latest.current.apply(cur.current.p);
            setRound((n) => n + 1);
          },
        }),
      );
    },
    [props.p, round],
  );
  return <div ref={ref} className="settings-form" />;
}

export function NotesPanel(props: {
  p: Profile;
  draft: Profile;
  notes: readonly DetectionNote[];
  closestPreset: string | null;
  merged: { line: string | null; notes: string[] } | null;
  customText: readonly string[];
  custom: CustomNames;
  apply: Apply;
  jump: (t: Target) => boolean;
  openNotes: ReadonlySet<number>;
  onOpenNote: (i: number, open: boolean) => void;
  details: boolean;
  onDetails: (open: boolean) => void;
}) {
  const latest = useRef(props);
  latest.current = props;
  const [round, setRound] = useState(0);
  const ref = useDrawn(
    (host) => {
      const open = new Set(props.openNotes);
      host.replaceChildren(
        renderNotesPanel(props.p, {
          notes: props.notes,
          closestPreset: props.closestPreset,
          merged: props.merged,
          customText: props.customText,
          custom: props.custom,
          openNotes: open,
          detailsOpen: props.details,
          onDetailsToggle: (on) => latest.current.onDetails(on),
          getProfile: () => latest.current.draft,
          apply: (next) => latest.current.apply(next),
          renderKeepingFocus: () => {
            for (const i of open) if (!latest.current.openNotes.has(i)) latest.current.onOpenNote(i, true);
            setRound((n) => n + 1);
          },
          jump: (t) => latest.current.jump(t),
        }),
      );
    },
    [props.p, props.notes, props.merged, props.custom, props.customText, props.closestPreset, round],
  );
  return <div ref={ref} />;
}

export function Guide(props: {
  presets: Profile[] | null;
  keepDefault: ReactNode;
  onDetect(): void;
  onLoadPresets(): void;
  onUsePreset(p: Profile | undefined): void;
}) {
  const latest = useRef(props);
  latest.current = props;
  const ref = useDrawn(
    (host) =>
      host.replaceChildren(
        ...renderGuide({
          presets: props.presets,
          keepDefaultButton: () => [],
          onDetect: () => latest.current.onDetect(),
          onLoadPresets: () => latest.current.onLoadPresets(),
          onUsePreset: (p) => latest.current.onUsePreset(p),
        }),
      ),
    [props.presets],
  );
  return (
    <>
      <div ref={ref} />
      {props.keepDefault}
    </>
  );
}
