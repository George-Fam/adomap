import { Combobox, Dropdown, Option } from '@fluentui/react-components';
import { useRef, useState } from 'react';
import type { AppState, Store } from '../../state/store';

/**
 * A labelled toolbar picker whose pick runs `apply` (a save, then a refresh). While it runs, the
 * picked value stays shown and another pick is ignored; then `current()` is shown (the picked
 * value, or the old one after a refusal or failure). Not disabled while the store is busy, so the
 * focus stays on it: `aria-disabled` says so, and `apply` refuses a pick while busy.
 *
 * A `Dropdown`; with `search`, a `Combobox` that narrows the options to those containing the typed
 * text (a long team list).
 */
export function PendingSelect({
  label,
  cls,
  busy,
  options,
  current,
  apply,
  search = false,
}: {
  label: string;
  cls?: string;
  busy: boolean;
  /** `[value, label]` pairs. */
  options: Array<[string, string]>;
  /** The saved value, read again once a pick is done. */
  current: () => string;
  apply: (value: string) => Promise<unknown>;
  search?: boolean;
}) {
  const [pending, setPending] = useState<string | null>(null);
  /** The pick running, read by a change that comes before the next render. */
  const running = useRef<string | null>(null);
  /** The text typed in the combobox; null: not typing, the shown value's label is shown. */
  const [query, setQuery] = useState<string | null>(null);

  const shown = pending ?? current();
  const shownLabel = options.find(([v]) => v === shown)?.[1] ?? '';

  const pick = (value: string | undefined): void => {
    // Typing past the shown label clears the combobox's selection: no pick, the query stays.
    if (value === undefined) return;
    setQuery(null);
    // Another pick while one runs or the store is busy is ignored (no pending flash); picking the
    // shown value again changes nothing.
    if (busy || running.current !== null || value === shown || !options.some(([v]) => v === value)) return;
    running.current = value;
    setPending(value);
    void apply(value).finally(() => {
      running.current = null;
      // Drawn with `current()`: the picked value, or the old one after a refusal or failure.
      setPending(null);
    });
  };

  const common = {
    className: cls,
    'aria-label': label,
    'aria-disabled': busy,
    selectedOptions: [shown],
    onOptionSelect: (_: unknown, d: { optionValue?: string }) => pick(d.optionValue),
  };

  if (!search)
    return (
      <Dropdown {...common} value={shownLabel}>
        {options.map(([v, l]) => (
          <Option key={v} value={v}>
            {l}
          </Option>
        ))}
      </Dropdown>
    );

  const typed = (query ?? '').trim().toLowerCase();
  const matches = typed === '' ? options : options.filter(([, l]) => l.toLowerCase().includes(typed));
  return (
    <Combobox
      {...common}
      value={query ?? shownLabel}
      onChange={(e) => setQuery(e.currentTarget.value)}
      onOpenChange={(_, d) => {
        if (!d.open) setQuery(null);
      }}
    >
      {matches.map(([v, l]) => (
        <Option key={v} value={v}>
          {l}
        </Option>
      ))}
      {matches.length === 0 && (
        <Option key="__none" value="__none" text="" disabled>
          No match
        </Option>
      )}
    </Combobox>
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
  if (!switcherShown(state)) return null;
  const projects = state.snapshot?.settings?.projects ?? [];
  return (
    <span className="switcher">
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
