import { Tab, TabList } from '@fluentui/react-components';
import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, type Ref } from 'react';
import { VIEWS, type ViewMode } from '../../domain/workspace';
import { uid } from '../shared/dom';

export interface TabIds {
  panel: string;
  tab: ReadonlyMap<ViewMode, string>;
}

export function useTabIds(): TabIds {
  return useMemo(
    () => ({
      panel: uid('ws-panel'),
      tab: new Map(VIEWS.map(([v]) => [v, uid('ws-tab')] as const)),
    }),
    [],
  );
}

export interface TabsHandle {
  focus?: () => void;
}

export function ViewTabs({
  view,
  ids,
  onPick,
  ref,
}: {
  view: ViewMode;
  ids: TabIds;
  onPick: (view: ViewMode) => void;
  ref?: Ref<TabsHandle>;
}) {
  const list = useRef<HTMLDivElement>(null);
  const current = useCallback(
    (): HTMLButtonElement | undefined =>
      [...(list.current?.querySelectorAll<HTMLButtonElement>('[role=tab]') ?? [])].find((b) => b.dataset.view === view),
    [view],
  );
  useImperativeHandle(ref, () => ({ focus: () => current()?.focus() }), [current]);

  useLayoutEffect(() => {
    current()?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [current]);

  return (
    <TabList
      className="ws-tabs"
      aria-label="Views"
      ref={list}
      selectedValue={view}
      onTabSelect={(_, d) => onPick(d.value as ViewMode)}
      onFocus={(e) => (e.target as HTMLElement).scrollIntoView?.({ block: 'nearest', inline: 'nearest' })}
    >
      {VIEWS.map(([v, label]) => (
        <Tab key={v} value={v} id={ids.tab.get(v)} aria-controls={ids.panel} data-view={v}>
          {label}
        </Tab>
      ))}
    </TabList>
  );
}
