import type { Profile } from '../../api/generated/Profile';
import type { ProjectOverlay } from '../../api/generated/ProjectOverlay';
import type { StateCategory } from '../../api/generated/StateCategory';
import { button, field, h, select, uid } from '../shared/dom';
import { saveText } from '../shared/exportActions';
import { reasonSuggestions, type Target } from './detectionNotes';
import * as edit from './profileEdit';

export interface EditorUiState {
  advanced: boolean;
  io: boolean;
  perType: boolean;
}

export interface EditorCallbacks {
  ui: EditorUiState;
  customText: readonly string[];
  getProfile(): Profile;
  apply(next: Profile): void;
  getOverlay(): ProjectOverlay;
  setOverlay(next: ProjectOverlay): void;
  getIoText(): string;
  setIoText(text: string): void;
  onImport(parsed: ReturnType<typeof edit.parseProfile>): void;
  onAreaPathNeedsField(): void;
  syncNotes(): void;
  note(kind: 'error' | 'info', text: string): void;
  render(): void;
}

const categoryOpts = edit.STATE_CATEGORIES.map((c): [string, string] => {
  const label = c.replace('_', ' ');
  return [c, label.charAt(0).toUpperCase() + label.slice(1)];
});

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

function checkbox(
  cb: EditorCallbacks,
  label: string,
  checked: boolean,
  on: (v: boolean) => Profile,
  column?: Target['column'],
): HTMLInputElement {
  const el = h('input', { type: 'checkbox', 'aria-label': label, 'data-col': column });
  el.checked = checked;
  el.addEventListener('change', () => {
    cb.apply(on(el.checked));
    cb.render();
  });
  return el;
}

/** Level names and order. Which type sits on which level is set in the types table. */
function levelsSection(p: Profile, cb: EditorCallbacks): HTMLElement {
  const sec = h('section', { class: 'group', 'data-section': 'levels' }, h('h3', {}, 'Levels (top-down)'));
  const list = h('div', { class: 'levels' });
  p.levels.forEach((lv, i) => {
    const name = h('input', { type: 'text', 'aria-label': `Name of level ${i + 1}` });
    name.value = lv.name;
    name.addEventListener('input', () => cb.apply(edit.renameLevel(cb.getProfile(), i, name.value)));
    name.addEventListener('change', cb.render);
    const up = button('↑', () => {
      cb.apply(edit.moveLevel(cb.getProfile(), i, -1));
      cb.render();
    });
    up.disabled = i === 0;
    up.setAttribute('aria-label', `Move level ${lv.name} up`);
    const down = button('↓', () => {
      cb.apply(edit.moveLevel(cb.getProfile(), i, 1));
      cb.render();
    });
    down.disabled = i === p.levels.length - 1;
    down.setAttribute('aria-label', `Move level ${lv.name} down`);
    const rm = button('Remove', () => {
      cb.apply(edit.removeLevel(cb.getProfile(), i));
      cb.render();
    });
    rm.disabled = lv.types.length > 0;
    rm.title = lv.types.length > 0 ? 'Move its types to another level first.' : '';
    rm.setAttribute('aria-label', `Remove level ${lv.name}`);
    list.append(h('div', { class: 'row' }, name, up, down, rm));
  });
  sec.append(
    list,
    button('Add level', () => {
      cb.apply(edit.addLevel(cb.getProfile()));
      cb.render();
    }),
  );
  return sec;
}

function typesSection(p: Profile, cb: EditorCallbacks): HTMLElement {
  const levelOpts: Array<[string, string]> = [
    ...p.levels.map((l, i): [string, string] => [String(i), l.name]),
    ['none', 'No level'],
  ];
  const rows = p.types.map((t) => {
    const at = p.levels.findIndex((l) => l.types.includes(t.name));
    const lvl = select(levelOpts, at < 0 ? 'none' : String(at));
    lvl.setAttribute('aria-label', `Level of ${t.name}`);
    lvl.addEventListener('change', () => {
      cb.apply(edit.moveType(cb.getProfile(), t.name, lvl.value === 'none' ? null : Number(lvl.value)));
      cb.render();
    });
    return h(
      'tr',
      {},
      h('th', { scope: 'row' }, t.name),
      h('td', {}, lvl),
      h(
        'td',
        { class: 'c' },
        checkbox(cb, `Hide ${t.name}`, p.hidden_types.includes(t.name), (v) =>
          edit.setTypeHidden(cb.getProfile(), t.name, v),
        ),
      ),
      h(
        'td',
        { class: 'c' },
        checkbox(
          cb,
          `${t.name} is an external dependency`,
          p.dependency_types.includes(t.name),
          (v) => edit.setDependencyType(cb.getProfile(), t.name, v),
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

function statesSection(p: Profile, cb: EditorCallbacks): HTMLElement {
  const allTypes = p.types.length;
  const rows = edit.stateRows(p);
  const body = h('tbody');
  // Mixed rows always show their types; this opens the others too. Hidden when no state is shared.
  const perTypeToggle = rows.some((r) => r.uses.length > 1)
    ? button(cb.ui.perType ? 'Same category for all types' : 'Set categories per type', () => {
        cb.ui.perType = !cb.ui.perType;
        cb.render();
      })
    : null;
  perTypeToggle?.classList.add('link');
  perTypeToggle?.setAttribute('aria-expanded', String(cb.ui.perType));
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
      cb.apply(edit.setCategoryByName(cb.getProfile(), row.name, cat.value as StateCategory));
      cb.render();
    });
    const open = mixed || cb.ui.perType;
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
          checkbox(cb, `Hide ${row.name}`, p.hidden_states.includes(row.name), (v) =>
            edit.setStateHidden(cb.getProfile(), row.name, v),
          ),
        ),
        h(
          'td',
          { class: 'c' },
          checkbox(
            cb,
            `${row.name} means blocked`,
            p.blocked_states.includes(row.name),
            (v) => edit.setBlockedState(cb.getProfile(), row.name, v),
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
          cb.apply(edit.setStateCategory(cb.getProfile(), u.t, u.s, one.value as StateCategory));
          cb.render();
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

function linksSection(p: Profile, cb: EditorCallbacks): HTMLElement {
  const parent = textInput(
    'Parent link',
    p.links.parent,
    (v) => cb.apply(edit.setParentLink(cb.getProfile(), v)),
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
      cb.apply(edit.removeDependencyLink(cb.getProfile(), i));
      cb.render();
    });
    rm.setAttribute('aria-label', `Remove dependency link ${i + 1}`);
    pairs.append(
      textInput(
        `Forward reference name of link ${i + 1}`,
        d.forward,
        (v) => cb.apply(edit.setDependencyLink(cb.getProfile(), i, 'forward', v)),
        'System.LinkTypes.Dependency-Forward',
      ),
      textInput(
        `Reverse reference name of link ${i + 1}`,
        d.reverse,
        (v) => cb.apply(edit.setDependencyLink(cb.getProfile(), i, 'reverse', v)),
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
        cb.apply(edit.addDependencyLink(cb.getProfile()));
        cb.render();
      }),
    ),
  );
}

function fieldsSection(p: Profile, cb: EditorCallbacks): HTMLElement {
  /** Suggestion lists of the inputs (not drawn). */
  const lists: HTMLElement[] = [];
  const rows = optionalFields.flatMap(([key, label, example]) => {
    // Left empty on purpose: "Not used", and never filled from the server.
    const placeholder = (q: Profile) => (edit.isDeclined(q, key) ? 'Not used' : example);
    const input = h('input', { type: 'text', autocomplete: 'off', placeholder: placeholder(p), 'data-field': key });
    input.value = p.fields[key] ?? '';
    // The blocked reason offers the project's custom text fields first (none is chosen for the user).
    const suggested = key === 'blocked_reason' ? reasonSuggestions(p, cb.customText) : [];
    const list =
      suggested.length > 0
        ? h('datalist', { id: uid('fl') }, ...suggested.map((r) => h('option', { value: r })))
        : null;
    if (list) {
      input.setAttribute('list', list.id);
      lists.push(list);
    }
    input.addEventListener('input', () => {
      cb.apply(edit.setField(cb.getProfile(), key, input.value));
      input.placeholder = placeholder(cb.getProfile());
    });
    // Once the field is set (on leaving it), its "set by hand" row goes.
    input.addEventListener('change', cb.syncNotes);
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

/** The active project's area path. A profile without an area path field takes the presets' one. */
function areaSection(cb: EditorCallbacks): HTMLElement {
  const area = textInput(
    'Area path',
    cb.getOverlay().area_path,
    (v) => cb.setOverlay({ ...cb.getOverlay(), area_path: v }),
    'Project\\Team',
  );
  area.addEventListener('change', () => {
    if (edit.needsAreaPathField(cb.getProfile(), cb.getOverlay().area_path)) cb.onAreaPathNeedsField();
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

function filterSection(cb: EditorCallbacks): HTMLElement {
  const filter = h('textarea', { rows: '3', spellcheck: 'false', 'aria-label': 'WIQL filter' });
  filter.value = cb.getOverlay().wiql_filter;
  filter.addEventListener('input', () => cb.setOverlay({ ...cb.getOverlay(), wiql_filter: filter.value }));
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

function ioSection(cb: EditorCallbacks): HTMLElement {
  const ta = h('textarea', { rows: '6', spellcheck: 'false', 'aria-label': 'Profile JSON' });
  ta.value = cb.getIoText();
  ta.addEventListener('input', () => cb.setIoText(ta.value));
  const exp = button('Export JSON', () => {
    const json = JSON.stringify(cb.getProfile(), null, 2);
    ta.value = json;
    cb.setIoText(json);
    void navigator.clipboard?.writeText(json).then(
      () => cb.note('info', 'Profile JSON shown below and copied to the clipboard.'),
      () => cb.note('info', 'Profile JSON shown below. Copy it manually.'),
    );
  });
  const dl = button('Download', () => {
    void saveText('adomap-profile.json', 'application/json', JSON.stringify(cb.getProfile(), null, 2)).then((r) =>
      cb.note(r.failed ? 'error' : 'info', r.line),
    );
  });
  const imp = button('Import pasted JSON', () => {
    try {
      cb.onImport(edit.parseProfile(ta.value));
    } catch (e) {
      cb.note('error', e instanceof Error ? e.message : String(e));
    }
  });
  return h('section', { class: 'stack' }, ta, h('div', { class: 'row' }, exp, dl, imp));
}

/** A folded section whose open state survives re-renders. */
function fold(ui: EditorUiState, key: 'advanced' | 'io', title: string, ...content: HTMLElement[]): HTMLElement {
  const d = h('details', { class: 'group', 'data-fold': key }, h('summary', {}, title), ...content);
  d.open = ui[key];
  d.addEventListener('toggle', () => (ui[key] = d.open));
  return d;
}

/** The profile editor form sections. */
export function renderEditorSections(p: Profile, cb: EditorCallbacks): HTMLElement[] {
  const name = h('input', { type: 'text' });
  name.value = p.name;
  name.addEventListener('input', () => cb.apply(edit.setName(cb.getProfile(), name.value)));
  return [
    field('Profile name', name),
    levelsSection(p, cb),
    typesSection(p, cb),
    statesSection(p, cb),
    fold(
      cb.ui,
      'advanced',
      'Advanced: link names, field names, area path, WIQL filter',
      linksSection(p, cb),
      fieldsSection(p, cb),
      areaSection(cb),
      filterSection(cb),
    ),
    fold(cb.ui, 'io', 'Export and import JSON', ioSection(cb)),
  ];
}
