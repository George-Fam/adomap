import { useRef, useState } from 'preact/hooks';
import type { AppState, Store } from '../../state/store';

/**
 * A labelled toolbar select whose pick runs `apply` (a save, then a refresh). While it runs, the
 * picked value stays shown and another pick is ignored; then `current()` is shown (the picked
 * value, or the old one after a refusal or failure). Not disabled while the store is busy, so the
 * focus stays on it: `aria-disabled` says so, and `apply` refuses a pick while busy.
 */
export function PendingSelect({
  label,
  cls,
  busy,
  options,
  current,
  apply,
}: {
  label: string;
  cls?: string;
  busy: boolean;
  /** `[value, label]` pairs. */
  options: Array<[string, string]>;
  /** The saved value, read again once a pick is done. */
  current: () => string;
  apply: (value: string) => Promise<unknown>;
}) {
  const [pending, setPending] = useState<string | null>(null);
  /** The pick running, read by a change that comes before the next render. */
  const running = useRef<string | null>(null);
  const [, redraw] = useState(0);

  const onChange = (e: Event): void => {
    // Another pick while one runs is ignored: drawing again puts the running pick back.
    if (running.current !== null) {
      redraw((n) => n + 1);
      return;
    }
    const value = (e.currentTarget as HTMLSelectElement).value;
    running.current = value;
    setPending(value);
    void apply(value).finally(() => {
      running.current = null;
      // Drawn with `current()`: the picked value, or the old one after a refusal or failure.
      setPending(null);
    });
  };

  return (
    <select class={cls} aria-label={label} aria-disabled={busy} value={pending ?? current()} onChange={onChange}>
      {options.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
}

/** Whether the project switcher shows: with two tracked projects or more. */
export function switcherShown(state: AppState): boolean {
  return (state.snapshot?.settings?.projects ?? []).length >= 2;
}

/**
 * The project switcher of the toolbar (desktop). Picking a project shows its cache at once,
 * then refreshes it (`Store.switchProject`). Hidden with fewer than two tracked projects.
 */
export function ProjectSwitcher({ store, state }: { store: Store; state: AppState }) {
  const projects = state.snapshot?.settings?.projects ?? [];
  return (
    <span class="switcher" hidden={!switcherShown(state)}>
      <PendingSelect
        label="Project"
        cls="project-switcher"
        busy={state.busy}
        options={projects.map((p) => [p.id, p.name])}
        current={() => store.get().snapshot?.settings?.active_project ?? ''}
        apply={(id) => store.switchProject(id)}
      />
    </span>
  );
}
