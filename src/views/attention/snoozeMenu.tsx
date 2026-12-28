import { Button, Menu, MenuItem, MenuList, MenuPopover, MenuTrigger } from '@fluentui/react-components';
import { ClockRegular } from '@fluentui/react-icons';
import type { KeyboardEvent, SyntheticEvent } from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { Snooze } from '../../state/projectPrefs';
import { shortEventDay } from '../shared/format';
import type { SnoozeOption } from './snooze';
import { SNOOZE } from './text';

// Portal menu events still bubble through the React tree to the grid row, which would open the item on click, Space, or Enter.
const ownEvents = {
  onClick: (e: SyntheticEvent): void => e.stopPropagation(),
  onKeyDown: (e: KeyboardEvent): void => {
    if (e.key === ' ' || e.key === 'Enter') e.stopPropagation();
  },
};

export function BringBack({ item, onPick }: { item: WorkItem; onPick: (id: number, snooze: null) => void }) {
  return (
    <span {...ownEvents}>
      <Button size="small" aria-label={SNOOZE.bringBackFor(item)} onClick={() => onPick(item.id, null)}>
        {SNOOZE.bringBack}
      </Button>
    </span>
  );
}

export function SnoozeMenu({
  item,
  options,
  onPick,
  now,
}: {
  item: WorkItem;
  options: readonly SnoozeOption[];
  onPick: (id: number, snooze: Snooze) => void;
  now: string;
}) {
  return (
    <span {...ownEvents}>
      <Menu>
        <MenuTrigger disableButtonEnhancement>
          <Button
            size="small"
            appearance="subtle"
            icon={<ClockRegular />}
            title={SNOOZE.action}
            aria-label={SNOOZE.actionFor(item)}
          />
        </MenuTrigger>
        <MenuPopover>
          <MenuList>
            {options.map(({ kind, snooze }) => (
              <MenuItem
                key={kind}
                disabled={snooze === null}
                secondaryContent={snooze === null ? SNOOZE.cannot[kind] : shortEventDay(snooze.until, now)}
                onClick={() => snooze && onPick(item.id, snooze)}
              >
                {SNOOZE.kinds[kind]}
              </MenuItem>
            ))}
          </MenuList>
        </MenuPopover>
      </Menu>
    </span>
  );
}
