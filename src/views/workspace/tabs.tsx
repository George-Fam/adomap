import { Tab, TabList } from '@fluentui/react-components';
import { useCallback, useImperativeHandle, useLayoutEffect, useMemo, useRef, type Ref } from 'react';
import { VIEW_GROUPS, type ViewMode } from '../../domain/workspace';
import { uid } from '../shared/dom';

/** The ids of the tab list's parts: each view's tab, each group's caption, and the panel. */
export interface TabIds {
  panel: string;
  tab: ReadonlyMap<ViewMode, string>;
  caption: ReadonlyMap<string, string>;
}

/** Ids for one tab list and its panel, the same on every render. */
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

/** What the workspace may ask of the tab list. */
export interface TabsHandle {
  /** Moves the keyboard focus to the selected tab. */
  focus?: () => void;
}

/**
 * The view switcher (#136): one ARIA tab list, its tabs grouped by purpose (Progress, Plan, Act,
 * Items) under muted captions. Manual activation: the arrow keys, Home and End move the focus,
 * Enter or Space (a click) opens the view, since a view may take a while to draw. Only the
 * selected tab is in the Tab order. The tabs control the panel `ids.panel`, labelled by the
 * selected tab.
 */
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

  // At narrow widths the tab list scrolls: keep the selected tab in sight.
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
