import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import { button, field, h, select, uid } from '../shared/dom';
import {
  noteKind,
  reviewTarget,
  sortNotes,
  summaryLine,
  unsetRows,
  type CustomNames,
  type Target,
} from './detectionNotes';
import * as edit from './profileEdit';

/** Most custom text fields a "set by hand" row offers; the field's list has them all. */
const MAX_ROW_SUGGESTIONS = 4;

export interface GuideCallbacks {
  presets: Profile[] | null;
  keepDefaultButton(): HTMLElement[];
  onDetect(): void;
  onLoadPresets(): void;
  onUsePreset(p: Profile | undefined): void;
}

/** The "Detect process" / "Load preset" starting step when there is no draft profile. */
export function renderGuide(cb: GuideCallbacks): HTMLElement[] {
  const box = h(
    'div',
    { class: 'stack' },
    h(
      'p',
      {},
      'The profile tells adomap which work item types, states and links to use. Start from the server or from a preset.',
    ),
    h(
      'div',
      { class: 'row' },
      button('Detect process', cb.onDetect, 'primary'),
      button('Load preset', cb.onLoadPresets),
      ...cb.keepDefaultButton(),
    ),
  );
  if (cb.presets) {
    if (cb.presets.length === 0) box.append(h('p', { class: 'muted' }, 'No presets available.'));
    else {
      const presets = cb.presets;
      const pick = select(
        presets.map((p, i): [string, string] => [String(i), p.name]),
        '0',
      );
      pick.id = 'preset-pick';
      box.append(
        field('Preset', pick),
        button('Use preset', () => cb.onUsePreset(presets[Number(pick.value)])),
      );
    }
  }
  return [box];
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

export interface NotesPanelCallbacks {
  notes: readonly DetectionNote[];
  closestPreset: string | null;
  merged: { line: string | null; notes: string[] } | null;
  customText: readonly string[];
  custom: CustomNames;
  openNotes: Set<number>;
  detailsOpen: boolean;
  onDetailsToggle(open: boolean): void;
  getProfile(): Profile;
  apply(next: Profile): void;
  renderKeepingFocus(): void;
  jump(t: Target): boolean;
}

/**
 * The notes of "Detect process": a summary line, the warnings to check (each with Review), what
 * is left to set by hand (each with Set, gone once set), and the other notes folded.
 */
export function renderNotesPanel(p: Profile, cb: NotesPanelCallbacks): HTMLElement {
  const sorted = sortNotes(cb.notes);
  const panel = h('section', { class: 'pn', 'aria-label': 'Detection' });
  panel.append(
    h(
      'p',
      { class: 'pn-summary' },
      h('span', { class: 'pn-tick', 'aria-hidden': 'true' }, '✓'),
      summaryLine(p, cb.closestPreset),
    ),
  );
  if (cb.merged?.line) panel.append(h('p', { class: 'pn-merge' }, cb.merged.line));
  if (cb.merged && cb.merged.notes.length > 0)
    panel.append(h('ul', { class: 'pn-list' }, ...cb.merged.notes.map((t) => h('li', { class: 'pn-row pn-warn' }, t))));
  if (sorted.warnings.length > 0) {
    const list = h('ul', { class: 'pn-list' });
    sorted.warnings.forEach((n, i) => {
      const target = reviewTarget(n);
      const text = h('span', { class: 'pn-text', id: uid('pn') }, n.message);
      const li = h('li', { class: 'pn-row pn-warn' }, text);
      const opened = (): boolean => cb.openNotes.has(i);
      li.classList.toggle('open', opened());
      // Review goes to the part of the profile the warning is about, and shows all of its text;
      // when no part can be told, it only shows or hides the text.
      const review = button('Review', () => {
        if (target) cb.openNotes.add(i);
        else if (opened()) cb.openNotes.delete(i);
        else cb.openNotes.add(i);
        li.classList.toggle('open', opened());
        if (!target) review.setAttribute('aria-expanded', String(opened()));
        if (target && !cb.jump(target)) review.title = 'That part of the profile is not shown.';
      });
      review.setAttribute('aria-describedby', text.id);
      if (!target) review.setAttribute('aria-expanded', String(opened()));
      li.append(review);
      list.append(li);
    });
    panel.append(h('div', { class: 'pn-block' }, h('h3', {}, 'Check'), list));
  }
  const rows = unsetRows(p, cb.customText, cb.custom);
  if (rows.length > 0) {
    const list = h('ul', { class: 'pn-list' });
    for (const r of rows) {
      const text = h('span', { class: 'pn-text', id: uid('pn') }, r.label);
      const suggested = r.suggestions ?? [];
      if (suggested.length > 0 && r.target.field) {
        // Offered, never chosen: a click sets the field, like typing it.
        const key = r.target.field;
        const picks = suggested.slice(0, MAX_ROW_SUGGESTIONS).map((ref) =>
          button(
            ref,
            () => {
              cb.apply(edit.setField(cb.getProfile(), key, ref));
              cb.renderKeepingFocus();
            },
            'pn-pick',
          ),
        );
        text.append(h('span', { class: 'pn-suggest' }, ' Custom text fields: ', ...picks));
      }
      const names = r.picks ?? [];
      if (names.length > 0 && r.target.column) {
        // Offered, never ticked for the user: a click ticks the box, like ticking it in the table.
        const column = r.target.column;
        const picks = names.slice(0, MAX_ROW_SUGGESTIONS).map((n) =>
          button(
            n,
            () => {
              cb.apply(
                column === 'blocked'
                  ? edit.setBlockedState(cb.getProfile(), n, true)
                  : edit.setDependencyType(cb.getProfile(), n, true),
              );
              cb.renderKeepingFocus();
            },
            'pn-pick',
          ),
        );
        const label = column === 'blocked' ? ' Custom states: ' : ' Custom types: ';
        text.append(h('span', { class: 'pn-suggest' }, label, ...picks));
      }
      const set = button('Set', () => cb.jump(r.target));
      set.setAttribute('aria-describedby', text.id);
      list.append(h('li', { class: 'pn-row pn-todo', 'data-row': r.id }, text, set));
    }
    panel.append(h('div', { class: 'pn-block' }, h('h3', {}, 'Not detected: set by hand'), list));
  }
  if (sorted.details.length > 0) {
    const d = h(
      'details',
      { class: 'pn-details' },
      h('summary', {}, `Detection details (${sorted.details.length})`),
      h(
        'ul',
        {},
        ...sorted.details.map((n) => h('li', { class: noteKind(n) === 'not_detected' ? 'pn-nd' : '' }, n.message)),
      ),
    );
    d.open = cb.detailsOpen;
    d.addEventListener('toggle', () => cb.onDetailsToggle(d.open));
    panel.append(d);
  }
  return panel;
}
