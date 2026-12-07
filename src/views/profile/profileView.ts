import type { DetectionNote } from '../../api/generated/DetectionNote';
import type { Profile } from '../../api/generated/Profile';
import type { StateCategory } from '../../api/generated/StateCategory';
import { store } from '../../state/store';
import { banner, button, field, h, select } from '../shell/dom';
import * as edit from './profileEdit';

export interface ProfileOptions {
  onSaved?: () => void;
}

/** Opens the profile dialog: guide when there is no profile, editor otherwise. */
export function openProfile(opts: ProfileOptions = {}): void {
  let draft: Profile | null = store.get().snapshot?.profile ?? null;
  let notes: DetectionNote[] = [];
  let presets: Profile[] | null = null;
  let message: { kind: 'error' | 'info'; text: string } | null = null;
  let ioText = '';
  /** View state kept across re-renders: whether categories show per type. */
  const ui = { perType: false };

  const dlg = h('dialog', { class: 'dialog wide', 'aria-labelledby': 'profile-title' });
  const body = h('div', { class: 'form' });
  dlg.append(body);

  const P = (): Profile => draft as Profile;
  const apply = (next: Profile): void => {
    draft = next;
    message = null;
  };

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
          button('Use preset', () => {
            const p = presets?.[Number(pick.value)];
            if (p) {
              notes = [];
              apply(p);
              render();
            }
          }),
        );
      }
    }
    return [box];
  }

  async function detect(): Promise<void> {
    const d = await store.detectProfile();
    if (d) {
      notes = d.notes;
      apply(d.profile);
    }
    render();
  }

  async function loadPresets(): Promise<void> {
    presets = (await store.listPresets()) ?? null;
    render();
  }

  function levelsSection(p: Profile): HTMLElement {
    const sec = h('section', { class: 'group' }, h('h3', {}, 'Levels (top-down)'));
    const levelOpts: Array<[string, string]> = [
      ['', 'Move to…'],
      ...p.levels.map((l, i): [string, string] => [String(i), l.name]),
    ];
    const moveSel = (type: string, from: number | null): HTMLSelectElement => {
      const s = select(
        [...levelOpts, ['none', 'Unassigned'] as [string, string]].filter(
          ([v]) => v !== (from === null ? 'none' : String(from)),
        ),
        '',
      );
      s.setAttribute('aria-label', `Move ${type} to level`);
      s.addEventListener('change', () => {
        if (s.value === '') return;
        apply(edit.moveType(P(), type, s.value === 'none' ? null : Number(s.value)));
        render();
      });
      return s;
    };
    p.levels.forEach((lv, i) => {
      const name = h('input', { type: 'text', 'aria-label': `Name of level ${i + 1}` });
      name.value = lv.name;
      name.addEventListener('input', () => apply(edit.renameLevel(P(), i, name.value)));
      name.addEventListener('change', render);
      const up = button('Up', () => {
        apply(edit.moveLevel(P(), i, -1));
        render();
      });
      up.disabled = i === 0;
      up.setAttribute('aria-label', `Move level ${lv.name} up`);
      const down = button('Down', () => {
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
      rm.setAttribute('aria-label', `Remove level ${lv.name}`);
      const types = h('ul', { class: 'chips' });
      for (const t of lv.types) types.append(h('li', {}, h('span', {}, t), moveSel(t, i)));
      sec.append(h('div', { class: 'level' }, h('div', { class: 'row' }, name, up, down, rm), types));
    });
    sec.append(
      button('Add level', () => {
        apply(edit.addLevel(P()));
        render();
      }),
    );
    const un = edit.unassignedTypes(p);
    if (un.length) {
      const ul = h('ul', { class: 'chips' });
      for (const t of un) ul.append(h('li', {}, h('span', {}, t), moveSel(t, null)));
      sec.append(h('h4', {}, 'Unassigned types'), ul);
    }
    return sec;
  }

  function checks(
    title: string,
    names: string[],
    hidden: string[],
    on: (n: string, v: boolean) => Profile,
    hint?: string,
  ): HTMLElement {
    const sec = h('section', { class: 'group' }, h('h3', {}, title));
    if (hint) sec.append(h('p', { class: 'hint' }, hint));
    const list = h('div', { class: 'checks' });
    for (const n of names) {
      const cb = h('input', { type: 'checkbox' });
      cb.checked = hidden.includes(n);
      cb.id = `${title}-${n}`.replace(/\s+/g, '_');
      cb.addEventListener('change', () => {
        apply(on(n, cb.checked));
        render();
      });
      list.append(h('div', { class: 'check' }, cb, h('label', { for: cb.id }, n)));
    }
    sec.append(list);
    return sec;
  }

  /** A text input that edits on every keystroke without re-rendering (keeps focus). */
  function textInput(label: string, value: string, onInput: (v: string) => void, placeholder = ''): HTMLInputElement {
    const input = h('input', { type: 'text', autocomplete: 'off', 'aria-label': label, placeholder });
    input.value = value;
    input.addEventListener('input', () => onInput(input.value));
    return input;
  }

  function linksSection(p: Profile): HTMLElement {
    const sec = h('section', { class: 'group' }, h('h3', {}, 'Link types'));
    sec.append(
      field(
        'Parent link (reference name)',
        textInput(
          'Parent link',
          p.links.parent,
          (v) => apply(edit.setParentLink(P(), v)),
          'System.LinkTypes.Hierarchy-Reverse',
        ),
        'The relation on a child that points to its parent.',
      ),
      h('h4', {}, 'Dependency links'),
      h(
        'p',
        { class: 'hint' },
        'Forward on item A to B means A is the predecessor of B. Reverse means B is the predecessor of A.',
      ),
    );
    p.links.dependencies.forEach((d, i) => {
      const rm = button('Remove', () => {
        apply(edit.removeDependencyLink(P(), i));
        render();
      });
      rm.setAttribute('aria-label', `Remove dependency link ${i + 1}`);
      sec.append(
        h(
          'div',
          { class: 'row link-pair' },
          textInput(
            `Forward reference name of link ${i + 1}`,
            d.forward,
            (v) => apply(edit.setDependencyLink(P(), i, 'forward', v)),
            'Forward name',
          ),
          textInput(
            `Reverse reference name of link ${i + 1}`,
            d.reverse,
            (v) => apply(edit.setDependencyLink(P(), i, 'reverse', v)),
            'Reverse name',
          ),
          rm,
        ),
      );
    });
    sec.append(
      button('Add dependency link', () => {
        apply(edit.addDependencyLink(P()));
        render();
      }),
    );
    return sec;
  }

  function checkbox(label: string, checked: boolean, on: (v: boolean) => Profile): HTMLInputElement {
    const cb = h('input', { type: 'checkbox', 'aria-label': label });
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
            checkbox(`${row.name} means blocked`, p.blocked_states.includes(row.name), (v) =>
              edit.setBlockedState(P(), row.name, v),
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
      { class: 'group' },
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

  /** Optional field inputs: key, label, placeholder (an example reference name only). */
  const optionalFields: Array<[edit.OptionalField, string, string]> = [
    ['priority', 'Priority field', 'Microsoft.VSTS.Common.Priority'],
    ['points', 'Points field', 'Microsoft.VSTS.Scheduling.StoryPoints'],
    ['blocked_reason', 'Blocked reason field', 'Custom.BlockingReason'],
    ['external_owner', 'External owner field', 'Custom.ExternalOwner'],
    ['changed_date', 'Changed date field', 'System.ChangedDate'],
    ['state_change_date', 'State change date field', 'Microsoft.VSTS.Common.StateChangeDate'],
    ['closed_date', 'Closed date field', 'Microsoft.VSTS.Common.ClosedDate'],
    ['target_date', 'Target date field', 'Microsoft.VSTS.Scheduling.TargetDate'],
    ['backlog_rank', 'Backlog rank field', 'Microsoft.VSTS.Common.StackRank'],
  ];

  function fieldsSection(p: Profile): HTMLElement {
    const inputs = optionalFields.map(([key, label, example]) => {
      const input = h('input', { type: 'text', autocomplete: 'off', placeholder: example });
      input.value = p.fields[key] ?? '';
      input.addEventListener('input', () => apply(edit.setField(P(), key, input.value)));
      return field(`${label} (reference name; empty for none)`, input);
    });
    const filter = h('textarea', { rows: '3', spellcheck: 'false' });
    filter.value = p.wiql_filter;
    filter.addEventListener('input', () => apply(edit.setFilter(P(), filter.value)));
    return h(
      'section',
      { class: 'group' },
      h('h3', {}, 'Fields and filter'),
      ...inputs,
      field('WIQL filter', filter, 'Extra condition joined with AND to the generated WHERE clause. Empty for none.'),
    );
  }

  function ioSection(): HTMLElement {
    const ta = h('textarea', { rows: '6', spellcheck: 'false' });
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
        apply(edit.parseProfile(ta.value));
        notes = [];
        render();
      } catch (e) {
        note('error', e instanceof Error ? e.message : String(e));
      }
    });
    return h(
      'section',
      { class: 'group' },
      h('h3', {}, 'Export and import'),
      field('Profile JSON', ta),
      h('div', { class: 'row' }, exp, dl, imp),
    );
  }

  function note(kind: 'error' | 'info', text: string): void {
    message = { kind, text };
    render();
  }

  function editor(p: Profile): HTMLElement[] {
    const name = h('input', { type: 'text' });
    name.value = p.name;
    name.addEventListener('input', () => apply(edit.setName(P(), name.value)));
    return [
      field('Profile name', name),
      levelsSection(p),
      checks(
        'Hidden types',
        p.types.map((t) => t.name),
        p.hidden_types,
        (n, v) => edit.setTypeHidden(P(), n, v),
        'Detection hides the types the closest preset hides (such as Task). Untick a type here to show it.',
      ),
      checks(
        'Dependency types',
        p.types.map((t) => t.name),
        p.dependency_types,
        (n, v) => edit.setDependencyType(P(), n, v),
      ),
      statesSection(p),
      linksSection(p),
      fieldsSection(p),
      ioSection(),
    ];
  }

  function render(): void {
    const kids: Array<Node | null> = [
      h('h2', { id: 'profile-title' }, draft ? 'Profile' : 'Set up the process profile'),
    ];
    const err = store.get().error;
    if (err) kids.push(banner('error', err.message));
    if (message) kids.push(banner(message.kind, message.text));
    for (const n of notes) kids.push(banner(n.severity === 'warning' ? 'warning' : 'info', n.message));
    kids.push(...(draft ? editor(draft) : guide()));
    const save = h('button', { type: 'button', class: 'primary' }, 'Save profile');
    save.disabled = !draft || store.get().busy;
    save.addEventListener('click', () => {
      if (!draft) return;
      void store.saveProfile(draft).then((ok) => {
        if (ok) {
          dlg.close();
          opts.onSaved?.();
        } else render();
      });
    });
    const actions = h('div', { class: 'actions' });
    if (draft) {
      // Back to "Detect process" / "Load preset". The saved profile stays until a new one is saved.
      actions.append(
        button('Detect or preset…', () => {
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
}
