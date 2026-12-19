import type { Settings } from '../../api/generated/Settings';
import type { AppState, Store } from '../../state/store';
import { h } from '../shared/dom';

export interface Switcher {
  /** The toolbar control: a labelled project picker. */
  el: HTMLElement;
  /** Shows the tracked projects of `state`. Hidden with fewer than two. */
  update(state: AppState): void;
}

/**
 * The project switcher of the toolbar (desktop). Picking a project shows its cache at once,
 * then refreshes it (`Store.switchProject`). A pick while the store is busy (a refresh) is
 * refused and the active project shown again.
 */
export function projectSwitcher(store: Store): Switcher {
  const pick = h('select', { class: 'project-switcher', 'aria-label': 'Project' });
  const el = h('span', { class: 'switcher' }, pick);
  let shown: Settings['projects'] | null = null;
  /** The project whose switch is in flight: shown until the switch ends. */
  let pending: string | null = null;
  const active = (): string => store.get().snapshot?.settings?.active_project ?? '';

  pick.addEventListener('change', () => {
    // One switch at a time: a pick during a switch keeps the project being switched to.
    if (pending !== null) {
      pick.value = pending;
      return;
    }
    const id = pick.value;
    pending = id;
    void store.switchProject(id).then(() => {
      pending = null;
      // Done: the active project (the picked one, or the old one after a refusal or failure).
      pick.value = active();
    });
  });

  return {
    el,
    update(state: AppState): void {
      const settings = state.snapshot?.settings;
      const projects = settings?.projects ?? [];
      el.hidden = projects.length < 2;
      const changed = projects !== shown;
      if (changed) {
        shown = projects;
        pick.replaceChildren(...projects.map((p) => h('option', { value: p.id }, p.name)));
      }
      // While a switch runs, the picked project stays shown.
      pick.value = pending ?? settings?.active_project ?? '';
      // Not disabled while busy, so the focus stays on it: a pick while busy is refused.
      pick.setAttribute('aria-disabled', String(state.busy));
    },
  };
}
