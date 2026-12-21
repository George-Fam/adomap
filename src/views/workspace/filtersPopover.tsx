import { Button, CounterBadge, Popover, PopoverSurface, PopoverTrigger } from '@fluentui/react-components';
import { FilterRegular } from '@fluentui/react-icons';
import { useState, type ReactNode } from 'react';

/**
 * The toolbar's level selects and filters (#138), `children`. Wide, they sit inline in the toolbar.
 * In a `narrow` toolbar they move into a popover under a "Filters" button, with a badge of the
 * `count` filters set and "Clear filters" (enabled with a filter set or a search `query`). The
 * popover moves the focus into it on open, closes on Escape and on an outside click, and gives the
 * focus back to the button.
 */
export function FiltersPopover({
  count,
  query,
  hidden,
  narrow,
  onClear,
  children,
}: {
  count: number;
  query: boolean;
  hidden: boolean;
  narrow: boolean;
  onClear: () => void;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  // Hidden (a view without filters) or wide again, it closes: it does not come back open.
  if (open && (hidden || !narrow)) setOpen(false);

  if (hidden) return null;
  if (!narrow) return <>{children}</>;
  return (
    <Popover open={open} onOpenChange={(_, d) => setOpen(d.open)} positioning="below-end" trapFocus>
      <PopoverTrigger disableButtonEnhancement>
        <Button
          className="ws-fbtn"
          icon={<FilterRegular />}
          aria-label={count === 0 ? 'Filters' : `Filters, ${count} set`}
          aria-expanded={open}
        >
          Filters
          {count > 0 && <CounterBadge className="ws-fbadge" count={count} size="small" aria-hidden="true" />}
        </Button>
      </PopoverTrigger>
      <PopoverSurface className="ws-fpop" aria-label="Filters">
        {children}
        <Button
          className="ws-fclear"
          disabled={count === 0 && !query}
          onClick={() => {
            onClear();
            setOpen(false);
          }}
        >
          Clear filters
        </Button>
      </PopoverSurface>
    </Popover>
  );
}
