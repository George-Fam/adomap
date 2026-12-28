import {
  makeStyles,
  Menu,
  MenuButton,
  menuButtonClassNames,
  MenuItem,
  MenuList,
  MenuPopover,
  MenuTrigger,
  shorthands,
  tokens,
} from '@fluentui/react-components';
import { WarningRegular } from '@fluentui/react-icons';
import { useRef } from 'react';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { Conflict } from '../../domain/roadmapConflicts';
import { plural } from '../shared/format';
import { conflictReason } from './facts';

const crit = {
  color: 'var(--crit)',
  ...shorthands.borderColor('var(--crit)'),
  [`& .${menuButtonClassNames.icon}`]: { color: 'var(--crit)' },
};
const quiet = { color: tokens.colorNeutralForeground3 };
const useStyles = makeStyles({
  button: {
    ...shorthands.border(tokens.strokeWidthThin, 'solid', 'var(--crit)'),
    fontWeight: tokens.fontWeightBold,
    ...crit,
    ':hover': crit,
    ':hover:active': crit,
  },
  popover: { maxWidth: 'min(480px, calc(100vw - 16px))' },
  item: { maxWidth: 'none' },
  sub: { fontSize: tokens.fontSizeBase200, lineHeight: tokens.lineHeightBase200 },
  // Readable although it is disabled: there is nothing to choose, but something to read.
  note: { maxWidth: 'none', fontSize: tokens.fontSizeBase200, ...quiet, ':hover': quiet, ':focus': quiet },
});

export function ConflictsMenu({
  conflicts,
  shown,
  byId,
  daysOf,
  onPick,
}: {
  conflicts: readonly Conflict[];
  shown: (id: number) => boolean;
  byId: ReadonlyMap<number, WorkItem>;
  daysOf: (c: Conflict) => number | null;
  onPick: (c: Conflict) => void;
}) {
  const s = useStyles();
  const button = useRef<HTMLButtonElement>(null);
  if (conflicts.length === 0) return null;
  const listed = conflicts.filter((c) => shown(c.succ));
  const hidden = conflicts.length - listed.length;
  const name = (id: number): string => `#${id} ${byId.get(id)?.title ?? ''}`;
  return (
    <Menu positioning="below-start">
      <MenuTrigger disableButtonEnhancement>
        <MenuButton ref={button} className={s.button} appearance="subtle" icon={<WarningRegular />}>
          {plural(conflicts.length, 'planning conflict')}
        </MenuButton>
      </MenuTrigger>
      <MenuPopover className={s.popover}>
        <MenuList>
          {listed.map((c) => (
            <MenuItem
              key={`${c.pred}>${c.succ}`}
              className={s.item}
              subText={{
                className: s.sub,
                children: (
                  <>
                    {`Waits on ${name(c.pred)}`}
                    <br />
                    {conflictReason(c, daysOf(c))}
                  </>
                ),
              }}
              onClick={() => {
                // First, so that the side panel gives the focus back to the button and not to this item, gone by then.
                button.current?.focus();
                onPick(c);
              }}
            >
              {name(c.succ)}
            </MenuItem>
          ))}
          {/* An item, so that the arrow keys reach it, also when it is the only one. */}
          {hidden > 0 && (
            <MenuItem disabled className={s.note}>
              {`${hidden} not listed: ${hidden === 1 ? 'card is' : 'cards are'} hidden on this board.`}
            </MenuItem>
          )}
        </MenuList>
      </MenuPopover>
    </Menu>
  );
}
