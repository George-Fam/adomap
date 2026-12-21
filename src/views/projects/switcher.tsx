import { Combobox, Dropdown, Option } from '@fluentui/react-components';
import { useRef, useState } from 'react';
import type { AppState, Store } from '../../state/store';

// Uses aria-disabled instead of disabled while busy so focus stays on the picker.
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
  options: Array<[string, string]>;
  current: () => string;
  apply: (value: string) => Promise<unknown>;
  search?: boolean;
}) {
  const [pending, setPending] = useState<string | null>(null);
  const running = useRef<string | null>(null);
  const [query, setQuery] = useState<string | null>(null);

  const shown = pending ?? current();
  const shownLabel = options.find(([v]) => v === shown)?.[1] ?? '';

  const pick = (value: string | undefined): void => {
    // Typing past the shown label clears the combobox's selection: no pick, the query stays.
    if (value === undefined) return;
    setQuery(null);
    if (busy || running.current !== null || value === shown || !options.some(([v]) => v === value)) return;
    running.current = value;
    setPending(value);
    void apply(value).finally(() => {
      running.current = null;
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
          No matches
        </Option>
      )}
    </Combobox>
  );
}

export function switcherShown(state: AppState): boolean {
  return (state.snapshot?.settings?.projects ?? []).length >= 2;
}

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
