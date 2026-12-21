import '../../styles/emptyState.css';
import type { ViewActions, ViewContext } from '../contract';
import { button, h } from './dom';

/** The hosting workspace may offer this; without it an empty state shows its line only. */
export type ClearableActions = ViewActions & { clearFilters?: () => void };

/** One plain line saying why a view is empty, and at most one action. */
export function emptyState(text: string, action?: { label: string; run: () => void }): HTMLElement {
  const el = h('div', { class: 'es', role: 'status' }, h('p', { class: 'es-text' }, text));
  if (action) el.append(button(action.label, action.run));
  return el;
}

/** "No card matches the filters" with a Clear filters action when the host offers one. */
export function noMatchState(actions: ViewActions): HTMLElement {
  const clear = (actions as ClearableActions).clearFilters;
  return emptyState('No card matches the filters.', clear ? { label: 'Clear filters', run: () => clear() } : undefined);
}

/** `emptyState` as a component: one line and at most one action. */
export function Empty({
  text,
  action,
  hidden,
  class: cls,
}: {
  text: string;
  action?: { label: string; run: () => void } | undefined;
  hidden?: boolean;
  /** Classes added after `es`. */
  class?: string;
}) {
  return (
    <div class={cls ? `es ${cls}` : 'es'} role="status" hidden={hidden}>
      <p class="es-text">{text}</p>
      {action && (
        <button type="button" class="" onClick={action.run}>
          {action.label}
        </button>
      )}
    </div>
  );
}

/** "No card matches the filters" with a Clear filters action when the host offers one. */
export function NoMatch({ actions, hidden, class: cls }: { actions: ViewActions; hidden?: boolean; class?: string }) {
  const clear = (actions as ClearableActions).clearFilters;
  return (
    <Empty
      text="No card matches the filters."
      action={clear ? { label: 'Clear filters', run: () => clear() } : undefined}
      hidden={hidden}
      class={cls}
    />
  );
}

/**
 * The view has no cards at the chosen levels. Say which level, and offer the highest other level
 * that has items (read from the profile's levels and the loaded items).
 */
export function noCardsState(ctx: ViewContext, actions: ViewActions): HTMLElement {
  const { profile, model, byId } = ctx;
  const here = profile.levels[model.cardLevel]?.name;
  const typeLevel = new Map<string, number>();
  profile.levels.forEach((l, i) => l.types.forEach((t) => typeLevel.set(t, i)));
  const has = new Set<number>();
  for (const it of byId.values()) {
    const i = typeLevel.get(it.item_type);
    if (i !== undefined) has.add(i);
  }
  has.delete(model.cardLevel);
  const other = [...has].sort((a, b) => a - b)[0];
  const text = here ? `No ${here} items to show.` : 'No cards to show at these levels.';
  if (other === undefined) return emptyState(`${text} Check the levels in Profile.`);
  const name = profile.levels[other]?.name ?? 'another level';
  return emptyState(text, { label: `Show ${name}`, run: () => actions.setCardLevel(other) });
}
