import { render, type ComponentChild, type VNode } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { ContentView } from '../contract';

/**
 * Preact glue for views still mounted through the imperative contracts (`ContentView`, dialogs).
 * `mount` renders `vnode` into `container` (emptied first: it may hold the previous view's DOM) and
 * returns the unmount, which runs every component's cleanup (listeners, imperative children).
 */
export function mount(container: HTMLElement, vnode: ComponentChild): () => void {
  // A root left mounted here would keep pointing at the nodes about to be removed.
  render(null, container);
  container.replaceChildren();
  render(vnode, container);
  return () => render(null, container);
}

/**
 * An imperative child: `build` draws into the host `div` and returns its teardown. Built again
 * only when one of `deps` changes, so the parent re-rendering for anything else leaves it alone.
 */
export function Imperative({
  build,
  deps,
  class: cls,
}: {
  /** Draws into `host`; a returned function is called on teardown. */
  build: (host: HTMLElement) => unknown;
  deps: readonly unknown[];
  /** The host's class, when the layout needs one (none: a plain block). */
  class?: string;
}) {
  const host = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    const teardown = build(el);
    return () => {
      if (typeof teardown === 'function') teardown();
      el.replaceChildren();
    };
  }, deps);
  return <div class={cls} ref={host} />;
}

/** A filter of the cards a content view shows. */
export type Visible = (id: number) => boolean;

/** The setters a content view's `ContentView` calls, assigned by its component on each render. */
export interface ViewHandle {
  setVisible?: (v: Visible) => void;
  setSelected?: (id: number | null) => void;
}

/**
 * Mounts a content view's component, which takes `handle` and calls `useViewHandle` on it: the
 * returned `ContentView` filters and selects through it, without drawing the view again.
 */
export function mountContent(container: HTMLElement, view: (handle: ViewHandle) => VNode): ContentView {
  const handle: ViewHandle = {};
  const unmount = mount(container, view(handle));
  return {
    setFilter: (v) => handle.setVisible?.(v),
    setSelected: (id) => handle.setSelected?.(id),
    destroy: unmount,
  };
}

/**
 * The filter and the selection the `ContentView` sets through `handle`. The selection is boxed so
 * that selecting the same card again renders (and scrolls to it) again.
 */
export function useViewHandle(handle: ViewHandle): { visible: Visible; sel: { id: number | null } } {
  const [visible, setVisible] = useState<Visible>(() => () => true);
  const [sel, setSel] = useState<{ id: number | null }>({ id: null });
  handle.setVisible = (v) => setVisible(() => v);
  handle.setSelected = (id) => setSel({ id });
  return { visible, sel };
}
