import type { ComponentChildren } from 'preact';
import { useState } from 'preact/hooks';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import { uid } from '../shared/dom';
import { Button, Select } from '../shared/preact';
import {
  noteKind,
  reviewTarget,
  sortNotes,
  summaryLine,
  unsetRows,
  type CustomNames,
  type Target,
  type UnsetRow,
} from './detectionNotes';
import * as edit from './profileEdit';
import type { Apply } from './profileSections';

/** Most custom text fields a "set by hand" row offers; the field's list has them all. */
const MAX_ROW_SUGGESTIONS = 4;

export interface GuideProps {
  presets: Profile[] | null;
  /** "Use the collection default", when offered. */
  keepDefault: ComponentChildren;
  onDetect(): void;
  onLoadPresets(): void;
  onUsePreset(p: Profile | undefined): void;
}

/** The "Detect process" / "Load preset" starting step when there is no draft profile. */
export function Guide({ presets, keepDefault, onDetect, onLoadPresets, onUsePreset }: GuideProps) {
  const [pick, setPick] = useState('0');
  return (
    <div class="stack">
      <p>
        The profile tells adomap which work item types, states and links to use. Start from the server or from a preset.
      </p>
      <div class="row">
        <Button cls="primary" onClick={onDetect}>
          Detect process
        </Button>
        <Button onClick={onLoadPresets}>Load preset</Button>
        {keepDefault}
      </div>
      {presets && presets.length === 0 && <p class="muted">No presets available.</p>}
      {presets && presets.length > 0 && (
        <>
          <div class="field">
            <label for="preset-pick">Preset</label>
            <Select
              id="preset-pick"
              options={presets.map((p, i): [string, string] => [String(i), p.name])}
              value={pick}
              onChange={setPick}
            />
          </div>
          <Button onClick={() => onUsePreset(presets[Number(pick)])}>Use preset</Button>
        </>
      )}
    </div>
  );
}

function flash(el: HTMLElement): void {
  el.classList.remove('pn-flash');
  void el.offsetWidth;
  el.classList.add('pn-flash');
  el.addEventListener('animationend', () => el.classList.remove('pn-flash'), { once: true });
}

/**
 * Scrolls to the part of the editor `t` names, opens the fold it is in, and marks it for a moment;
 * a field or a checkbox column takes the focus. False when it is not on the page.
 */
export function jumpToTarget(body: HTMLElement, t: Target, openAdvanced: () => void): boolean {
  if (t.section === 'links' || t.section === 'fields') {
    openAdvanced();
    const fold = body.querySelector<HTMLDetailsElement>('details[data-fold="advanced"]');
    if (fold) fold.open = true;
  }
  const section = body.querySelector<HTMLElement>(`[data-section="${t.section}"]`);
  const input = t.field ? body.querySelector<HTMLElement>(`[data-field="${t.field}"]`) : null;
  const mark = input ?? section;
  if (!mark) return false;
  mark.scrollIntoView({ behavior: 'smooth', block: 'center' });
  flash(mark);
  const focus =
    input ?? (t.column ? section?.querySelector<HTMLElement>(`input[data-col="${t.column}"]`) : null) ?? null;
  if (t.column && section)
    for (const c of section.querySelectorAll<HTMLElement>(`input[data-col="${t.column}"]`)) flash(c);
  focus?.focus({ preventScroll: true });
  return true;
}

export interface NotesProps {
  /** The profile the panel reflects: the draft, but a field's keystrokes count on leaving it. */
  p: Profile;
  /** The draft, which a suggestion picked edits. */
  draft: Profile;
  notes: readonly DetectionNote[];
  closestPreset: string | null;
  merged: { line: string | null; notes: string[] } | null;
  customText: readonly string[];
  custom: CustomNames;
  apply: Apply;
  /** Goes to the part of the editor `t` names; false when it is not on the page. */
  jump: (t: Target) => boolean;
  /** The warnings opened with Review (by index); kept by the dialog across Detect or preset. */
  openNotes: Set<number>;
  /** Whether "Detection details" is open; kept by the dialog across detections. */
  details: boolean;
  onDetails: (open: boolean) => void;
}

function Warning({
  n,
  i,
  openNotes,
  jump,
}: {
  n: DetectionNote;
  i: number;
  openNotes: Set<number>;
  jump: NotesProps['jump'];
}) {
  const [open, setOpenState] = useState(() => openNotes.has(i));
  const setOpen = (on: boolean): void => {
    if (on) openNotes.add(i);
    else openNotes.delete(i);
    setOpenState(on);
  };
  const [missing, setMissing] = useState(false);
  const [id] = useState(() => uid('pn'));
  const target = reviewTarget(n);
  // Review goes to the part of the profile the warning is about, and shows all of its text;
  // when no part can be told, it only shows or hides the text.
  const review = (): void => {
    setOpen(target ? true : !open);
    if (target && !jump(target)) setMissing(true);
  };
  return (
    <li class={`pn-row pn-warn${open ? ' open' : ''}`}>
      <span class="pn-text" id={id}>
        {n.message}
      </span>
      <button
        type="button"
        aria-describedby={id}
        aria-expanded={target ? undefined : open}
        title={missing ? 'That part of the profile is not shown.' : undefined}
        onClick={review}
      >
        Review
      </button>
    </li>
  );
}

function TodoRow({ r, draft, apply, jump }: { r: UnsetRow } & Pick<NotesProps, 'draft' | 'apply' | 'jump'>) {
  const [id] = useState(() => uid('pn'));
  const key = r.target.field;
  const column = r.target.column;
  // Offered, never chosen: a click sets the field (or ticks the box), like typing it.
  const fields = key ? (r.suggestions ?? []).slice(0, MAX_ROW_SUGGESTIONS) : [];
  const names = column ? (r.picks ?? []).slice(0, MAX_ROW_SUGGESTIONS) : [];
  return (
    <li class="pn-row pn-todo" data-row={r.id}>
      <span class="pn-text" id={id}>
        {r.label}
        {key && fields.length > 0 && (
          <span class="pn-suggest">
            {' Custom text fields: '}
            {fields.map((ref) => (
              <Button key={ref} cls="pn-pick" onClick={() => apply(edit.setField(draft, key, ref))}>
                {ref}
              </Button>
            ))}
          </span>
        )}
        {column && names.length > 0 && (
          <span class="pn-suggest">
            {column === 'blocked' ? ' Custom states: ' : ' Custom types: '}
            {names.map((n) => (
              <Button
                key={n}
                cls="pn-pick"
                onClick={() =>
                  apply(
                    column === 'blocked'
                      ? edit.setBlockedState(draft, n, true)
                      : edit.setDependencyType(draft, n, true),
                  )
                }
              >
                {n}
              </Button>
            ))}
          </span>
        )}
      </span>
      <button type="button" aria-describedby={id} onClick={() => jump(r.target)}>
        Set
      </button>
    </li>
  );
}

/**
 * The notes of "Detect process": a summary line, the warnings to check (each with Review), what
 * is left to set by hand (each with Set, gone once set), and the other notes folded.
 */
export function NotesPanel(props: NotesProps) {
  const { p, merged } = props;
  const sorted = sortNotes(props.notes);
  const rows = unsetRows(p, props.customText, props.custom);
  return (
    <section class="pn" aria-label="Detection">
      <p class="pn-summary">
        <span class="pn-tick" aria-hidden="true">
          ✓
        </span>
        {summaryLine(p, props.closestPreset)}
      </p>
      {merged?.line && <p class="pn-merge">{merged.line}</p>}
      {merged && merged.notes.length > 0 && (
        <ul class="pn-list">
          {merged.notes.map((t, i) => (
            <li key={i} class="pn-row pn-warn">
              {t}
            </li>
          ))}
        </ul>
      )}
      {sorted.warnings.length > 0 && (
        <div class="pn-block">
          <h3>Check</h3>
          <ul class="pn-list">
            {sorted.warnings.map((n, i) => (
              <Warning key={`${i}:${n.message}`} n={n} i={i} openNotes={props.openNotes} jump={props.jump} />
            ))}
          </ul>
        </div>
      )}
      {rows.length > 0 && (
        <div class="pn-block">
          <h3>Not detected: set by hand</h3>
          <ul class="pn-list">
            {rows.map((r) => (
              <TodoRow key={r.id} r={r} draft={props.draft} apply={props.apply} jump={props.jump} />
            ))}
          </ul>
        </div>
      )}
      {sorted.details.length > 0 && (
        <details class="pn-details" open={props.details} onToggle={(e) => props.onDetails(e.currentTarget.open)}>
          <summary>{`Detection details (${sorted.details.length})`}</summary>
          <ul>
            {sorted.details.map((n, i) => (
              <li key={i} class={noteKind(n) === 'not_detected' ? 'pn-nd' : ''}>
                {n.message}
              </li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
