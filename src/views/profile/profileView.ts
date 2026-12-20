import type { AppError } from '../../api/generated/AppError';
import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { Settings } from '../../api/generated/Settings';
import type { StateCategory } from '../../api/generated/StateCategory';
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
import { banner, button, field, h, select, uid } from '../shared/dom';
import '../../styles/profile.css';
import {
  customNames,
  noteKind,
  reasonSuggestions,
  reviewTarget,
  sortNotes,
  summaryLine,
  unsetRows,
  type CustomNames,
  type Target,
} from './detectionNotes';
import * as edit from './profileEdit';
import { mergeDetected, mergeLine } from './profileMerge';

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
/** Most custom text fields a "set by hand" row offers; the field's list has them all. */
const MAX_ROW_SUGGESTIONS = 4;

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
  let armed: { confirm: HTMLElement; disarm: () => void } | null = null;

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

  function guide(): HTMLElement[] {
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
        button('Detect process', () => void detect(), 'primary'),
        button('Load preset', () => void loadPresets()),
        ...keepDefaultButton(),
      ),
    );
    if (presets) {
      if (presets.length === 0) box.append(h('p', { class: 'muted' }, 'No presets available.'));
      else {
        const pick = select(
          presets.map((p, i): [string, string] => [String(i), p.name]),
          '0',
        );
        pick.id = 'preset-pick';
        box.append(
          field('Preset', pick),
          button('Use preset', () => void usePreset(presets?.[Number(pick.value)])),
        );
      }
    }
    return [box];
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
      const presets = await presetsForFields();
      custom = Array.isArray(presets) ? customNames(P(), presets) : { states: [], types: [] };
    }
    render();
  }

  async function loadPresets(): Promise<void> {
    presets = (await store.listPresets()) ?? null;
    render();
  }

  /** Level names and order. Which type sits on which level is set in the types table. */
  function levelsSection(p: Profile): HTMLElement {
    const sec = h('section', { class: 'group', 'data-section': 'levels' }, h('h3', {}, 'Levels (top-down)'));
    const list = h('div', { class: 'levels' });
    p.levels.forEach((lv, i) => {
      const name = h('input', { type: 'text', 'aria-label': `Name of level ${i + 1}` });
      name.value = lv.name;
      name.addEventListener('input', () => apply(edit.renameLevel(P(), i, name.value)));
      name.addEventListener('change', render);
      const up = button('↑', () => {
        apply(edit.moveLevel(P(), i, -1));
        render();
      });
      up.disabled = i === 0;
      up.setAttribute('aria-label', `Move level ${lv.name} up`);
      const down = button('↓', () => {
        apply(edit.moveLevel(P(), i, 1));
        render();
      });
      down.disabled = i === p.levels.length - 1;
      down.setAttribute('aria-label', `Move level ${lv.name} down`);
      const rm = button('Remove', () => {
        apply(edit.removeLevel(P(), i));
        render();
      });
      rm.disabled = lv.types.length > 0;
      rm.title = lv.types.length > 0 ? 'Move its types to another level first.' : '';
      rm.setAttribute('aria-label', `Remove level ${lv.name}`);
      list.append(h('div', { class: 'row' }, name, up, down, rm));
    });
    sec.append(
      list,
      button('Add level', () => {
        apply(edit.addLevel(P()));
        render();
      }),
    );
    return sec;
  }

  function checkbox(
    label: string,
    checked: boolean,
    on: (v: boolean) => Profile,
    column?: Target['column'],
  ): HTMLInputElement {
    const cb = h('input', { type: 'checkbox', 'aria-label': label, 'data-col': column });
    cb.checked = checked;
    cb.addEventListener('change', () => {
      apply(on(cb.checked));
      render();
    });
    return cb;
  }

  /** Same column widths in the types and states tables, so their columns line up. */
  const cols = (): HTMLElement =>
    h(
      'colgroup',
      {},
      h('col'),
      h('col', { class: 'col-pick' }),
      h('col', { class: 'col-check' }),
      h('col', { class: 'col-check' }),
    );

  function typesSection(p: Profile): HTMLElement {
    const levelOpts: Array<[string, string]> = [
      ...p.levels.map((l, i): [string, string] => [String(i), l.name]),
      ['none', 'No level'],
    ];
    const rows = p.types.map((t) => {
      const at = p.levels.findIndex((l) => l.types.includes(t.name));
      const lvl = select(levelOpts, at < 0 ? 'none' : String(at));
      lvl.setAttribute('aria-label', `Level of ${t.name}`);
      lvl.addEventListener('change', () => {
        apply(edit.moveType(P(), t.name, lvl.value === 'none' ? null : Number(lvl.value)));
        render();
      });
      return h(
        'tr',
        {},
        h('th', { scope: 'row' }, t.name),
        h('td', {}, lvl),
        h(
          'td',
          { class: 'c' },
          checkbox(`Hide ${t.name}`, p.hidden_types.includes(t.name), (v) => edit.setTypeHidden(P(), t.name, v)),
        ),
        h(
          'td',
          { class: 'c' },
          checkbox(
            `${t.name} is an external dependency`,
            p.dependency_types.includes(t.name),
            (v) => edit.setDependencyType(P(), t.name, v),
            'external',
          ),
        ),
      );
    });
    return h(
      'section',
      { class: 'group', 'data-section': 'types' },
      h('h3', {}, 'Types'),
      h(
        'p',
        { class: 'hint' },
        'Detection hides the types the closest preset hides (such as Task), because most maps do not need them. Untick Hidden to show a type. External dependency: the type stands for work outside the team.',
      ),
      h(
        'table',
        { class: 'ptable' },
        cols(),
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { scope: 'col' }, 'Type'),
            h('th', { scope: 'col' }, 'Level'),
            h('th', { scope: 'col', class: 'c' }, 'Hidden'),
            h('th', { scope: 'col', class: 'c' }, 'External'),
          ),
        ),
        h('tbody', {}, ...rows),
      ),
    );
  }

  /** A text input that edits on every keystroke without re-rendering (keeps focus). */
  function textInput(label: string, value: string, onInput: (v: string) => void, placeholder = ''): HTMLInputElement {
    const input = h('input', { type: 'text', autocomplete: 'off', 'aria-label': label, placeholder });
    input.value = value;
    input.addEventListener('input', () => onInput(input.value));
    return input;
  }

  /** A label and its control on one grid row, the label tied to the control by id. */
  function kvRow(label: string, control: HTMLElement): HTMLElement[] {
    control.id ||= uid('kv');
    return [h('label', { for: control.id }, label), control];
  }

  function linksSection(p: Profile): HTMLElement {
    const parent = textInput(
      'Parent link',
      p.links.parent,
      (v) => apply(edit.setParentLink(P(), v)),
      'System.LinkTypes.Hierarchy-Reverse',
    );
    const pairs = h(
      'div',
      { class: 'link-grid' },
      h('span', { class: 'col-head' }, 'Forward'),
      h('span', { class: 'col-head' }, 'Reverse'),
      h('span'),
    );
    p.links.dependencies.forEach((d, i) => {
      const rm = button('Remove', () => {
        apply(edit.removeDependencyLink(P(), i));
        render();
      });
      rm.setAttribute('aria-label', `Remove dependency link ${i + 1}`);
      pairs.append(
        textInput(
          `Forward reference name of link ${i + 1}`,
          d.forward,
          (v) => apply(edit.setDependencyLink(P(), i, 'forward', v)),
          'System.LinkTypes.Dependency-Forward',
        ),
        textInput(
          `Reverse reference name of link ${i + 1}`,
          d.reverse,
          (v) => apply(edit.setDependencyLink(P(), i, 'reverse', v)),
          'System.LinkTypes.Dependency-Reverse',
        ),
        rm,
      );
    });
    return h(
      'section',
      { class: 'group', 'data-section': 'links' },
      h('h3', {}, 'Link types'),
      h('p', { class: 'hint' }, 'Reference names, as on the server.'),
      h('div', { class: 'kv' }, ...kvRow('Parent', parent)),
      h('p', { class: 'hint' }, 'The link on a child that points to its parent.'),
      h('h4', {}, 'Dependencies'),
      h('p', { class: 'hint' }, 'Forward on item A to B means A comes before B. Reverse means B comes before A.'),
      pairs,
      h(
        'div',
        { class: 'row' },
        button('Add dependency link', () => {
          apply(edit.addDependencyLink(P()));
          render();
        }),
      ),
    );
  }

  const categoryOpts = edit.STATE_CATEGORIES.map((c): [string, string] => {
    const label = c.replace('_', ' ');
    return [c, label.charAt(0).toUpperCase() + label.slice(1)];
  });

  function statesSection(p: Profile): HTMLElement {
    const allTypes = p.types.length;
    const rows = edit.stateRows(p);
    const body = h('tbody');
    // Mixed rows always show their types; this opens the others too. Hidden when no state is shared.
    const perTypeToggle = rows.some((r) => r.uses.length > 1)
      ? button(ui.perType ? 'Same category for all types' : 'Set categories per type', () => {
          ui.perType = !ui.perType;
          render();
        })
      : null;
    perTypeToggle?.classList.add('link');
    perTypeToggle?.setAttribute('aria-expanded', String(ui.perType));
    for (const row of rows) {
      const cats = new Set(row.uses.map((u) => u.category));
      const mixed = cats.size > 1;
      const cat = select(
        mixed ? [['', 'Mixed'], ...categoryOpts] : categoryOpts,
        mixed ? '' : (row.uses[0]?.category ?? ''),
      );
      cat.setAttribute('aria-label', `Category of ${row.name}`);
      cat.addEventListener('change', () => {
        if (cat.value === '') return;
        apply(edit.setCategoryByName(P(), row.name, cat.value as StateCategory));
        render();
      });
      const open = mixed || ui.perType;
      const label = h('th', { scope: 'row' }, row.name);
      if (row.uses.length < allTypes) {
        label.append(h('span', { class: 'muted' }, ` (${row.uses.map((u) => u.type).join(', ')})`));
      }
      const catCell = h('td', {}, cat);
      body.append(
        h(
          'tr',
          {},
          label,
          catCell,
          h(
            'td',
            { class: 'c' },
            checkbox(`Hide ${row.name}`, p.hidden_states.includes(row.name), (v) =>
              edit.setStateHidden(P(), row.name, v),
            ),
          ),
          h(
            'td',
            { class: 'c' },
            checkbox(
              `${row.name} means blocked`,
              p.blocked_states.includes(row.name),
              (v) => edit.setBlockedState(P(), row.name, v),
              'blocked',
            ),
          ),
        ),
      );
      if (open && row.uses.length > 1) {
        for (const u of row.uses) {
          const one = select(categoryOpts, u.category);
          one.setAttribute('aria-label', `Category of ${row.name} in ${u.type}`);
          one.addEventListener('change', () => {
            apply(edit.setStateCategory(P(), u.t, u.s, one.value as StateCategory));
            render();
          });
          body.append(h('tr', { class: 'sub' }, h('th', { scope: 'row' }, u.type), h('td', {}, one), h('td'), h('td')));
        }
      }
    }
    return h(
      'section',
      { class: 'group', 'data-section': 'states' },
      h('h3', {}, 'States'),
      h(
        'p',
        { class: 'hint' },
        'Names come from the server. The category decides what counts as not started, in progress, done or removed.',
      ),
      h(
        'table',
        { class: 'ptable' },
        cols(),
        h(
          'thead',
          {},
          h(
            'tr',
            {},
            h('th', { scope: 'col' }, 'State'),
            h('th', { scope: 'col' }, 'Category'),
            h('th', { scope: 'col', class: 'c' }, 'Hidden'),
            h('th', { scope: 'col', class: 'c' }, 'Blocked'),
          ),
        ),
        body,
      ),
      perTypeToggle,
    );
  }

  /** A folded section whose open state survives re-renders. */
  function fold(key: 'advanced' | 'io' | 'profiles', title: string, ...content: HTMLElement[]): HTMLElement {
    const d = h('details', { class: 'group', 'data-fold': key }, h('summary', {}, title), ...content);
    d.open = ui[key];
    d.addEventListener('toggle', () => (ui[key] = d.open));
    return d;
  }

  /** Optional field inputs: key, label, placeholder (an example reference name only). */
  const optionalFields: Array<[edit.OptionalField, string, string]> = [
    ['priority', 'Priority', 'Microsoft.VSTS.Common.Priority'],
    ['points', 'Points', 'Microsoft.VSTS.Scheduling.StoryPoints'],
    ['blocked_reason', 'Blocked reason', 'Custom.BlockingReason'],
    ['blocked_flag', 'Blocked flag (Yes/No)', 'Microsoft.VSTS.CMMI.Blocked'],
    ['external_owner', 'External owner', 'Custom.ExternalOwner'],
    ['changed_date', 'Changed date', 'System.ChangedDate'],
    ['state_change_date', 'State change date', 'Microsoft.VSTS.Common.StateChangeDate'],
    ['activated_date', 'Activated date', 'Microsoft.VSTS.Common.ActivatedDate'],
    ['closed_date', 'Closed date', 'Microsoft.VSTS.Common.ClosedDate'],
    ['target_date', 'Target date', 'Microsoft.VSTS.Scheduling.TargetDate'],
    ['backlog_rank', 'Backlog rank', 'Microsoft.VSTS.Common.StackRank'],
    ['area_path', 'Area path', 'System.AreaPath'],
  ];

  function fieldsSection(p: Profile): HTMLElement {
    /** Suggestion lists of the inputs (not drawn). */
    const lists: HTMLElement[] = [];
    const rows = optionalFields.flatMap(([key, label, example]) => {
      // Left empty on purpose: "Not used", and never filled from the server.
      const placeholder = (q: Profile) => (edit.isDeclined(q, key) ? 'Not used' : example);
      const input = h('input', { type: 'text', autocomplete: 'off', placeholder: placeholder(p), 'data-field': key });
      input.value = p.fields[key] ?? '';
      // The blocked reason offers the project's custom text fields first (none is chosen for the user).
      const suggested = key === 'blocked_reason' ? reasonSuggestions(p, customText) : [];
      const list =
        suggested.length > 0
          ? h('datalist', { id: uid('fl') }, ...suggested.map((r) => h('option', { value: r })))
          : null;
      if (list) {
        input.setAttribute('list', list.id);
        lists.push(list);
      }
      input.addEventListener('input', () => {
        apply(edit.setField(P(), key, input.value));
        input.placeholder = placeholder(P());
      });
      // Once the field is set (on leaving it), its "set by hand" row goes.
      input.addEventListener('change', syncNotes);
      return kvRow(label, input);
    });
    return h(
      'section',
      { class: 'group', 'data-section': 'fields' },
      h('h3', {}, 'Fields'),
      h(
        'p',
        { class: 'hint' },
        'Reference names, as on the server. Leave a field empty if the server does not have it or you do not use it: an emptied field is not filled from the server.',
      ),
      h('div', { class: 'kv' }, ...rows),
      ...lists,
    );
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
    const presets = await presetsForFields();
    if (!draft || !edit.needsAreaPathField(draft, overlay.area_path)) return;
    if (!Array.isArray(presets)) {
      message = {
        kind: 'error',
        text: `This project has an area path, but the profile names no area path field, and the presets could not be read (${presets.message}). Set it under Fields.`,
      };
      return;
    }
    const field = edit.presetAreaPathField(draft, presets);
    if (!field) {
      message = {
        kind: 'error',
        text: 'This project has an area path, but the profile names no area path field. Set it under Fields.',
      };
      return;
    }
    apply(edit.setField(draft, 'area_path', field));
    message = {
      kind: 'info',
      text:
        `The profile named no area path field: it now uses ${field} (see Fields). Save to keep it.` +
        (users() > 1
          ? ' The profile is shared: on Save, choose to change it for all its projects or to fork a copy for this one.'
          : ''),
    };
  }

  /** The active project's area path. A profile without an area path field takes the presets' one. */
  function areaSection(): HTMLElement {
    const area = textInput(
      'Area path',
      overlay.area_path,
      (v) => {
        overlay = { ...overlay, area_path: v };
        message = null;
      },
      'Project\\Team',
    );
    area.addEventListener('change', () => {
      if (edit.needsAreaPathField(P(), overlay.area_path)) void fillAreaPathField().then(renderKeepingFocus);
    });
    return h(
      'section',
      { class: 'group' },
      h('h3', {}, 'Area path'),
      h(
        'p',
        { class: 'hint' },
        'Only items under this area path, for this project only. Empty for all. Uses the area path field above.',
      ),
      area,
    );
  }

  function filterSection(): HTMLElement {
    const filter = h('textarea', { rows: '3', spellcheck: 'false', 'aria-label': 'WIQL filter' });
    filter.value = overlay.wiql_filter;
    filter.addEventListener('input', () => {
      overlay = { ...overlay, wiql_filter: filter.value };
      message = null;
    });
    return h(
      'section',
      { class: 'group' },
      h('h3', {}, 'WIQL filter'),
      h(
        'p',
        { class: 'hint' },
        'Extra condition joined with AND to the generated WHERE clause, for this project only. Empty for none.',
      ),
      filter,
    );
  }

  function ioSection(): HTMLElement {
    const ta = h('textarea', { rows: '6', spellcheck: 'false', 'aria-label': 'Profile JSON' });
    ta.value = ioText;
    ta.addEventListener('input', () => (ioText = ta.value));
    const exp = button('Export JSON', () => {
      ta.value = ioText = JSON.stringify(P(), null, 2);
      void navigator.clipboard?.writeText(ioText).then(
        () => note('info', 'Profile JSON shown below and copied to the clipboard.'),
        () => note('info', 'Profile JSON shown below. Copy it manually.'),
      );
    });
    const dl = button('Download', () => {
      const url = URL.createObjectURL(new Blob([JSON.stringify(P(), null, 2)], { type: 'application/json' }));
      const a = h('a', { href: url, download: 'adomap-profile.json' });
      document.body.append(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    });
    const imp = button('Import pasted JSON', () => {
      try {
        const parsed = edit.parseProfile(ta.value);
        apply(parsed.profile);
        fresh = true;
        if (parsed.wiqlFilter !== null) overlay = { ...overlay, wiql_filter: parsed.wiqlFilter };
        notes = [];
        merged = null;
        left = null;
        render();
      } catch (e) {
        note('error', e instanceof Error ? e.message : String(e));
      }
    });
    return h('section', { class: 'stack' }, ta, h('div', { class: 'row' }, exp, dl, imp));
  }

  /** "Delete" then, in its place, "Confirm delete" (any other click or a render cancels it). */
  function deleteButtons(id: string, name: string): HTMLButtonElement[] {
    const busy = store.get().busy;
    const confirm = button('Confirm delete', () => {
      armed = null;
      void store.deleteProfile(id).then(render);
    });
    const del = button('Delete', () => {
      armed?.disarm();
      del.hidden = true;
      confirm.hidden = false;
      confirm.focus();
      armed = {
        confirm,
        disarm: () => {
          confirm.hidden = true;
          del.hidden = false;
          armed = null;
        },
      };
    });
    del.setAttribute('aria-label', `Delete ${name}`);
    confirm.setAttribute('aria-label', `Confirm delete of ${name}`);
    confirm.hidden = true;
    del.disabled = confirm.disabled = busy;
    return [del, confirm];
  }

  /** "2 projects: Atlas, Borealis", or "0 projects". */
  function usedBy(settings: Settings | null | undefined, ids: string[]): string {
    const names = projectNames(settings, ids);
    const count = ids.length === 1 ? '1 project' : `${ids.length} projects`;
    if (names.length === 0) return count;
    return names.length === ids.length ? `${count}: ${names.join(', ')}` : nameList(names, ids.length);
  }

  /** Every saved profile, the projects using it, and which one is the collection default. */
  function profilesSection(): HTMLElement | null {
    const snap = store.get().snapshot;
    const list = snap?.profiles ?? [];
    if (list.length === 0 || !snap?.settings) return null;
    armed = null;
    const rows = list.map((p) => {
      const n = p.projects.length;
      const isDefault = snap.settings?.default_profile_id === p.id;
      const make = button('Make collection default', () => {
        void saveDefaults((s) => withCollectionDefault(s, p.id)).then(render);
      });
      make.setAttribute('aria-label', `Make ${p.name} the collection default`);
      make.disabled = store.get().busy;
      const processDefault = Object.values(snap.settings?.process_defaults ?? {}).includes(p.id);
      // No project uses it and it is no default: it can go. The host checks this again.
      const del = n === 0 && !isDefault && !processDefault ? deleteButtons(p.id, p.name) : [];
      return h(
        'tr',
        {},
        h('th', { scope: 'row' }, p.name),
        h('td', {}, usedBy(snap.settings, p.projects)),
        h('td', {}, h('div', { class: 'row' }, isDefault ? h('strong', {}, 'Collection default') : make, ...del)),
      );
    });
    return fold(
      'profiles',
      'Profiles of this collection',
      h(
        'p',
        { class: 'hint' },
        'A project uses the profile pinned on it, else the profile of its process, else the collection default.',
      ),
      h('table', { class: 'ptable' }, h('tbody', {}, ...rows)),
    );
  }

  function note(kind: 'error' | 'info', text: string): void {
    message = { kind, text };
    render();
  }

  /**
   * Scrolls to the part of the editor `t` names, opens the fold it is in, and marks it for a moment;
   * a field or a checkbox column takes the focus. False when it is not on the page.
   */
  function jump(t: Target): boolean {
    if (t.section === 'links' || t.section === 'fields') {
      ui.advanced = true;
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

  function flash(el: HTMLElement): void {
    el.classList.remove('pn-flash');
    void el.offsetWidth;
    el.classList.add('pn-flash');
    el.addEventListener('animationend', () => el.classList.remove('pn-flash'), { once: true });
  }

  /** Redraws the notes panel after an edit that did not re-render the dialog. */
  function syncNotes(): void {
    if (!notesPanel || !draft) return;
    const next = notesSection(draft);
    notesPanel.replaceWith(next);
    notesPanel = next;
  }

  /**
   * The notes of "Detect process": a summary line, the warnings to check (each with Review), what
   * is left to set by hand (each with Set, gone once set), and the other notes folded.
   */
  function notesSection(p: Profile): HTMLElement {
    const sorted = sortNotes(notes);
    const panel = h('section', { class: 'pn', 'aria-label': 'Detection' });
    panel.append(
      h(
        'p',
        { class: 'pn-summary' },
        h('span', { class: 'pn-tick', 'aria-hidden': 'true' }, '✓'),
        summaryLine(p, closestPreset),
      ),
    );
    if (merged?.line) panel.append(h('p', { class: 'pn-merge' }, merged.line));
    if (merged && merged.notes.length > 0)
      panel.append(h('ul', { class: 'pn-list' }, ...merged.notes.map((t) => h('li', { class: 'pn-row pn-warn' }, t))));
    if (sorted.warnings.length > 0) {
      const list = h('ul', { class: 'pn-list' });
      sorted.warnings.forEach((n, i) => {
        const target = reviewTarget(n);
        const text = h('span', { class: 'pn-text', id: uid('pn') }, n.message);
        const li = h('li', { class: 'pn-row pn-warn' }, text);
        const opened = (): boolean => openNotes.has(i);
        li.classList.toggle('open', opened());
        // Review goes to the part of the profile the warning is about, and shows all of its text;
        // when no part can be told, it only shows or hides the text.
        const review = button('Review', () => {
          if (target) openNotes.add(i);
          else if (opened()) openNotes.delete(i);
          else openNotes.add(i);
          li.classList.toggle('open', opened());
          if (!target) review.setAttribute('aria-expanded', String(opened()));
          if (target && !jump(target)) review.title = 'That part of the profile is not shown.';
        });
        review.setAttribute('aria-describedby', text.id);
        if (!target) review.setAttribute('aria-expanded', String(opened()));
        li.append(review);
        list.append(li);
      });
      panel.append(h('div', { class: 'pn-block' }, h('h3', {}, 'Check'), list));
    }
    const rows = unsetRows(p, customText, custom);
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
                apply(edit.setField(P(), key, ref));
                renderKeepingFocus();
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
                apply(column === 'blocked' ? edit.setBlockedState(P(), n, true) : edit.setDependencyType(P(), n, true));
                renderKeepingFocus();
              },
              'pn-pick',
            ),
          );
          const label = column === 'blocked' ? ' Custom states: ' : ' Custom types: ';
          text.append(h('span', { class: 'pn-suggest' }, label, ...picks));
        }
        const set = button('Set', () => jump(r.target));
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
      d.open = ui.details;
      d.addEventListener('toggle', () => (ui.details = d.open));
      panel.append(d);
    }
    return panel;
  }

  function editor(p: Profile): HTMLElement[] {
    const name = h('input', { type: 'text' });
    name.value = p.name;
    name.addEventListener('input', () => apply(edit.setName(P(), name.value)));
    return [
      field('Profile name', name),
      levelsSection(p),
      typesSection(p),
      statesSection(p),
      fold(
        'advanced',
        'Advanced: link names, field names, area path, WIQL filter',
        linksSection(p),
        fieldsSection(p),
        areaSection(),
        filterSection(),
      ),
      fold('io', 'Export and import JSON', ioSection()),
    ];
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

  /**
   * "Atlas, Borealis and Cygnus", or "Atlas and 2 others" when only some of the `total` projects
   * have a known name (the web extension counts projects it has no settings entry for).
   */
  function nameList(names: string[], total: number): string {
    const unnamed = total - names.length;
    const parts = unnamed > 0 ? [...names, `${unnamed} other${unnamed === 1 ? '' : 's'}`] : names;
    if (names.length === 0) return `${total} other project${total === 1 ? '' : 's'}`;
    return parts.length === 1 ? (parts[0] ?? '') : `${parts.slice(0, -1).join(', ')} and ${parts[parts.length - 1]}`;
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
    notesPanel = draft && notes.length > 0 ? notesSection(draft) : null;
    kids.push(notesPanel);
    kids.push(...(draft ? editor(draft) : guide()));
    const profiles = profilesSection();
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
