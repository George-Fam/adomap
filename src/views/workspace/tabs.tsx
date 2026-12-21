import { useLayoutEffect, useMemo, useRef } from 'preact/hooks';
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
  handle,
}: {
  view: ViewMode;
  ids: TabIds;
  onPick: (view: ViewMode) => void;
  handle: TabsHandle;
}) {
  const list = useRef<HTMLDivElement>(null);
  const tabs = (): HTMLButtonElement[] => [...(list.current?.querySelectorAll<HTMLButtonElement>('[role=tab]') ?? [])];
  const current = (): HTMLButtonElement | undefined => tabs().find((b) => b.dataset.view === view);
  handle.focus = () => current()?.focus();

  // At narrow widths the tab list scrolls: keep the selected tab in sight.
  useLayoutEffect(() => {
    current()?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }, [view]);

  const onKeyDown = (e: KeyboardEvent): void => {
    const all = tabs();
    const i = all.findIndex((b) => b === document.activeElement);
    if (i < 0) return;
    const n = all.length;
    const to =
      e.key === 'ArrowRight'
        ? (i + 1) % n
        : e.key === 'ArrowLeft'
          ? (i - 1 + n) % n
          : e.key === 'Home'
            ? 0
            : e.key === 'End'
              ? n - 1
              : -1;
    if (to < 0) return;
    e.preventDefault();
    const b = all[to];
    b?.focus();
    b?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  };

  return (
    <div class="ws-tabs" role="tablist" aria-label="Views" ref={list} onKeyDown={onKeyDown}>
      {VIEW_GROUPS.map((g) => (
        <div key={g.id} class="ws-tabgroup" data-group={g.id}>
          <span class="ws-tabcap" id={ids.caption.get(g.id)} aria-hidden="true">
            {g.caption}
          </span>
          <span class="ws-seg">
            {g.views.map(([v, label]) => (
              <button
                key={v}
                type="button"
                role="tab"
                id={ids.tab.get(v)}
                aria-controls={ids.panel}
                aria-describedby={ids.caption.get(g.id)}
                aria-selected={v === view}
                tabIndex={v === view ? 0 : -1}
                data-view={v}
                onClick={() => onPick(v)}
              >
                {label}
              </button>
            ))}
          </span>
        </div>
      ))}
    </div>
  );
}
