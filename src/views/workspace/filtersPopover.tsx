import type { ComponentChildren } from 'preact';
import { useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import { uid } from '../shared/dom';

/**
 * The toolbar's level selects and filters (#138), `children`. Wide, they sit inline in the toolbar
 * and the button is hidden: the stylesheet lays the parts out (`display: contents`). In a narrow
 * toolbar (a container query) they move into a popover under a "Filters" button, with a badge of
 * the `count` filters set and "Clear filters" (enabled with a filter set or a search `query`). The
 * popover closes on Escape, on an outside click and when the focus leaves it; opening moves the
 * focus into it, Escape returns it to the button.
 */
export function FiltersPopover({
  count,
  query,
  hidden,
  onClear,
  children,
}: {
  count: number;
  query: boolean;
  hidden: boolean;
  onClear: () => void;
  children: ComponentChildren;
}) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const popId = useMemo(() => uid('ws-fpop'), []);
  // Hidden (a view without filters), it closes: it does not come back open, nor listen meanwhile.
  useLayoutEffect(() => {
    if (hidden) setOpen(false);
  }, [hidden]);

  useLayoutEffect(() => {
    if (!open) return;
    const first = [...(pop.current?.querySelectorAll<HTMLElement>('select, input, button') ?? [])].find(
      (c) => !(c as HTMLInputElement).disabled && c.getClientRects().length > 0,
    );
    first?.focus();
  }, [open]);

  // A layout effect: listening from the moment the popover shows.
  useLayoutEffect(() => {
    if (!open || hidden) return;
    const onOutside = (e: Event): void => {
      if (!box.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onOutside, true);
    return () => document.removeEventListener('pointerdown', onOutside, true);
  }, [open, hidden]);

  return (
    <div
      class={`ws-fbox${open ? ' is-open' : ''}`}
      ref={box}
      hidden={hidden}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !open) return;
        // Only the popover closes: not the detail panel too.
        e.stopPropagation();
        setOpen(false);
        toggle.current?.focus();
      }}
      onFocusOut={(e) => {
        const to = e.relatedTarget as Node | null;
        if (open && to && !box.current?.contains(to)) setOpen(false);
      }}
    >
      <button
        type="button"
        class="ws-fbtn"
        ref={toggle}
        aria-expanded={open}
        aria-controls={popId}
        aria-label={count === 0 ? 'Filters' : `Filters, ${count} set`}
        onClick={() => setOpen(!open)}
      >
        Filters
        <span class="chip ws-fbadge" aria-hidden="true" hidden={count === 0}>
          {String(count)}
        </span>
      </button>
      <div class="ws-fpop" id={popId} role="group" aria-label="Filters" ref={pop}>
        {children}
        <button
          type="button"
          class="ws-fclear"
          disabled={count === 0 && !query}
          onClick={() => {
            onClear();
            toggle.current?.focus();
            setOpen(false);
          }}
        >
          Clear filters
        </button>
      </div>
    </div>
  );
}
