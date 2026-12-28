import {
  Menu,
  MenuButton,
  MenuGroup,
  MenuGroupHeader,
  MenuItemRadio,
  MenuList,
  MenuPopover,
  MenuTrigger,
  Toolbar,
  ToolbarRadioButton,
  ToolbarRadioGroup,
} from '@fluentui/react-components';
import type { Ref } from 'react';
import { IN_BAR, MORE } from './text';

interface Filter {
  key: string;
  label: string;
  count: number;
  // Snoozed rows it leaves out: with some, a filter without rows has still found something.
  asleep: number;
}

export function FilterBar({
  filters,
  picked,
  onPick,
  ref,
}: {
  filters: readonly Filter[];
  picked: string;
  onPick: (key: string) => void;
  ref: Ref<HTMLDivElement>;
}) {
  const bar = filters.filter((f) => IN_BAR.has(f.key));
  const more = filters.filter((f) => !IN_BAR.has(f.key));
  const some = more.filter((f) => f.count + f.asleep > 0);
  const nothing = more.filter((f) => !some.includes(f));
  const chosen = more.find((f) => f.key === picked);
  const item = (f: Filter) => (
    <MenuItemRadio
      key={f.key}
      name="filter"
      value={f.key}
      persistOnClick={false}
      secondaryContent={some.includes(f) ? String(f.count) : undefined}
    >
      {f.label}
    </MenuItemRadio>
  );
  return (
    <Toolbar
      ref={ref}
      className="att-filters"
      size="small"
      aria-label="Attention filters"
      checkedValues={{ filter: [picked] }}
      onCheckedValueChange={(_, d) => onPick(d.checkedItems[0] ?? 'all')}
    >
      <ToolbarRadioGroup className="att-chips">
        {bar.map((f) => (
          <ToolbarRadioButton
            key={f.key}
            name="filter"
            value={f.key}
            appearance="subtle"
            className={f.key === picked ? 'att-chip is-on' : 'att-chip'}
          >
            {`${f.label} ${f.count}`}
          </ToolbarRadioButton>
        ))}
      </ToolbarRadioGroup>
      {more.length > 0 && (
        <Menu checkedValues={{ filter: [picked] }} onCheckedValueChange={(_, d) => onPick(d.checkedItems[0] ?? 'all')}>
          <MenuTrigger disableButtonEnhancement>
            <MenuButton size="small" appearance="subtle" className={chosen ? 'att-chip is-on' : 'att-chip'}>
              {chosen ? MORE.chosen(chosen.label, chosen.count) : MORE.button(some.length)}
            </MenuButton>
          </MenuTrigger>
          <MenuPopover>
            <MenuList>
              {some.map(item)}
              {nothing.length > 0 && (
                <MenuGroup>
                  <MenuGroupHeader>{MORE.nothing}</MenuGroupHeader>
                  {nothing.map(item)}
                </MenuGroup>
              )}
            </MenuList>
          </MenuPopover>
        </Menu>
      )}
    </Toolbar>
  );
}
