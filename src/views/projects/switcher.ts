import type { Settings } from '../../api/generated/Settings';
import type { AppState, Store } from '../../state/store';
import { h } from '../shared/dom';

/** A toolbar picker: the control, and how it shows the store's state. */
export interface Picker {
  el: HTMLElement;
  update(state: AppState): void;
}

/**
 * A labelled toolbar select whose pick runs `apply` (a save, then a refresh). While it runs, the
 * picked value stays shown and another pick is ignored; then `current()` is shown (the picked
 * value, or the old one after a refusal or failure). Not disabled while the store is busy, so the
 * focus stays on it: `aria-disabled` says so, and `apply` refuses a pick while busy.
 */
export function pendingSelect(
  label: string,
  apply: (value: string) => Promise<unknown>,
  current: () => string,
): { pick: HTMLSelectElement; show(state: AppState): void } {
  const pick = h('select', { 'aria-label': label });
  let pending: string | null = null;
  pick.addEventListener('change', () => {
    if (pending !== null) {
      pick.value = pending;
      return;
    }
    const value = pick.value;
    pending = value;
    void apply(value).then(() => {
      pending = null;
      pick.value = current();
    });
  });
  return {
    pick,
    show(state: AppState): void {
      pick.value = pending ?? current();
      pick.setAttribute('aria-disabled', String(state.busy));
    },
  };
}

/**
 * The project switcher of the toolbar (desktop). Picking a project shows its cache at once,
 * then refreshes it (`Store.switchProject`). Hidden with fewer than two tracked projects.
 */
export function projectSwitcher(store: Store): Picker {
  const active = (): string => store.get().snapshot?.settings?.active_project ?? '';
  const { pick, show } = pendingSelect('Project', (id) => store.switchProject(id), active);
  pick.classList.add('project-switcher');
  const el = h('span', { class: 'switcher' }, pick);
  let shown: Settings['projects'] | null = null;

  return {
    el,
    update(state: AppState): void {
      const projects = state.snapshot?.settings?.projects ?? [];
      el.hidden = projects.length < 2;
      if (projects !== shown) {
        shown = projects;
        pick.replaceChildren(...projects.map((p) => h('option', { value: p.id }, p.name)));
      }
      show(state);
    },
  };
}
