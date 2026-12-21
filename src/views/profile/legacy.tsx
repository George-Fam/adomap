import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import type { CustomNames, Target } from './detectionNotes';
import type { Apply } from './profileSections';
import { jumpToTarget as jumpInForm, renderGuide, renderNotesPanel } from './profileNotesPanel';

/*
 * Transition only: the detection notes and the guide not converted to React yet, drawn by their
 * imperative code inside the React Profile dialog, with the props of the React components that
 * replace them.
 */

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
