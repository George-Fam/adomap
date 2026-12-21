import { Tab, TabList } from '@fluentui/react-components';
import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, type Ref } from 'react';
import { VIEW_GROUPS, type ViewMode } from '../../domain/workspace';
import { uid } from '../shared/dom';

export interface TabIds {
  panel: string;
  tab: ReadonlyMap<ViewMode, string>;
  caption: ReadonlyMap<string, string>;
}

export function useTabIds(): TabIds {
  return useMemo(
    () => ({
      panel: uid('ws-panel'),
      tab: new Map(VIEW_GROUPS.flatMap((g) => g.views.map(([v]) => [v, uid('ws-tab')] as const))),
      caption: new Map(VIEW_GROUPS.map((g) => [g.id, uid('ws-cap')] as const)),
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
      {VIEW_GROUPS.map((g) => (
        // Layout only: the tab list holds the tabs, the wrappers are no part of it for assistive technology.
        <div key={g.id} className="ws-tabgroup" data-group={g.id} role="presentation">
          <span className="ws-tabcap" id={ids.caption.get(g.id)} aria-hidden="true">
            {g.caption}
          </span>
          <span className="ws-seg" role="presentation">
            {g.views.map(([v, label]) => (
              <Tab
                key={v}
                value={v}
                id={ids.tab.get(v)}
                aria-controls={ids.panel}
                aria-describedby={ids.caption.get(g.id)}
                data-view={v}
              >
                {label}
              </Tab>
            ))}
          </span>
        </div>
      ))}
    </TabList>
  );
}
