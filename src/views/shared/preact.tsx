import { render, type ComponentChild, type ComponentChildren, type VNode } from 'preact';
import { useLayoutEffect, useRef, useState } from 'preact/hooks';
import type { Profile } from '../../api/generated/Profile';
import type { WorkItem } from '../../api/generated/WorkItem';
import type { ContentView } from '../contract';
import { stateClasses } from './helpers';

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

/** Renders its children as given. Used memoised (`useMemo(() => <Frozen>...</Frozen>)`): Preact skips a reused vnode. */
export function Frozen({ children }: { children: ComponentChildren }) {
  return <>{children}</>;
}

/**
 * An element built by imperative code, in place: a `<span class={cls}>` host takes the children of
 * what `make` returns (a `<span class={cls}>` too), so the markup is the same as appending it.
 * Built once.
 */
export function Adopted({ cls, make }: { cls: string; make: () => HTMLElement }) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const el = host.current;
    if (!el) return;
    el.append(...make().childNodes);
    return () => el.replaceChildren();
  }, []);
  return <span class={cls} ref={host} />;
}

/** A plain `type="button"` button, as `button()` in dom.ts draws it. */
export function Button(props: {
  onClick: () => void;
  children: ComponentChildren;
  cls?: string;
  /** The accessible name, when the text is not enough. */
  label?: string;
  disabled?: boolean;
  hidden?: boolean;
  title?: string;
}) {
  return (
    <button
      type="button"
      class={props.cls ?? ''}
      aria-label={props.label}
      disabled={props.disabled}
      hidden={props.hidden}
      title={props.title}
      onClick={props.onClick}
    >
      {props.children}
    </button>
  );
}

/** A select of `[value, label]` options, as `select()` in dom.ts drew it. */
export function Select(props: {
  options: Array<[string, string]>;
  value: string;
  label?: string;
  id?: string;
  onChange: (v: string) => void;
}) {
  return (
    <select
      id={props.id}
      aria-label={props.label}
      value={props.value}
      onChange={(e) => props.onChange(e.currentTarget.value)}
    >
      {props.options.map(([v, l]) => (
        <option key={v} value={v}>
          {l}
        </option>
      ))}
    </select>
  );
}

/** A status banner, as `banner()` in dom.ts draws it: an error is an alert, the others a status. */
export function Banner({
  kind,
  class: cls,
  children,
}: {
  kind: 'error' | 'warning' | 'info';
  /** Classes added after `banner <kind>`. */
  class?: string;
  children: ComponentChildren;
}) {
  return (
    <div class={`banner ${kind}${cls ? ` ${cls}` : ''}`} role={kind === 'error' ? 'alert' : 'status'}>
      {children}
    </div>
  );
}

/** A state `<span>` carrying `base`, `s-<category>` and optional `is-blocked` (`stateClasses`). */
export function StateChip({ item, profile, base }: { item: WorkItem; profile: Profile; base: string }) {
  return <span class={`${base} ${stateClasses(item, profile).join(' ')}`}>{item.state}</span>;
}
