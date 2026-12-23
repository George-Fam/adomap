import { ToolbarButton } from '@fluentui/react-components';
import { ArrowCollapseAllRegular, ArrowExpandAllRegular } from '@fluentui/react-icons';
import { useLayoutEffect, useRef } from 'react';
import type { ContentViewProps, GroupKey, ViewActions } from '../contract';

export const groupKey = (item: { id: number } | null | undefined): GroupKey => item?.id ?? null;

export function useFold({
  selected,
  ready,
  foldedGroupOf,
  show,
  actions,
}: {
  selected: ContentViewProps['selected'];
  ready: boolean;
  foldedGroupOf: (id: number) => GroupKey | undefined;
  show: (id: number) => void;
  actions: ViewActions;
}): (key: GroupKey, head: HTMLElement) => void {
  const held = useRef<{ head: HTMLElement; top: number } | null>(null);
  const seen = useRef<ContentViewProps['selected'] | null>(null);
  const due = useRef<number | null>(null);
  // No dependency list: must re-run after each render until an opened group's row is rendered.
  useLayoutEffect(() => {
    // Keep the clicked header under the pointer: in team lanes the same group folds in other
    // lanes above it, and a sticky header jumps when its own rows collapse.
    const h = held.current;
    held.current = null;
    if (h) h.head.closest('.rm-scroll')?.scrollBy(0, h.head.getBoundingClientRect().top - h.top);
    // Team lanes draw no rows until they have a width.
    if (!ready) return;
    // selected is a new object per selection, so re-selecting the same card still reveals it,
    // while folding the already-selected card's group does not re-open it.
    if (seen.current !== selected) {
      seen.current = selected;
      due.current = selected.id;
    }
    const id = due.current;
    if (id === null) return;
    // A card selected from another tab or the conflict button may sit in a folded group:
    // open the group first so the row has a position to scroll to on the next render.
    const key = foldedGroupOf(id);
    if (key !== undefined) {
      actions.setGroupsOpen([key], true);
      return;
    }
    due.current = null;
    show(id);
  });
  return (key, head) => {
    held.current = { head, top: head.getBoundingClientRect().top };
    actions.toggleGroup(key);
  };
}

export function FoldButtons({
  keys,
  collapsed,
  actions,
}: {
  keys: readonly GroupKey[];
  collapsed: ReadonlySet<GroupKey>;
  actions: ViewActions;
}) {
  const folded = keys.filter((k) => collapsed.has(k)).length;
  return (
    <>
      <ToolbarButton
        appearance="subtle"
        icon={<ArrowCollapseAllRegular />}
        disabledFocusable={folded === keys.length}
        onClick={() => actions.setGroupsOpen(keys, false)}
      >
        Collapse all
      </ToolbarButton>
      <ToolbarButton
        appearance="subtle"
        icon={<ArrowExpandAllRegular />}
        disabledFocusable={folded === 0}
        onClick={() => actions.setGroupsOpen(keys, true)}
      >
        Expand all
      </ToolbarButton>
    </>
  );
}
