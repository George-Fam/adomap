import { Button, CounterBadge, Popover, PopoverSurface, PopoverTrigger } from '@fluentui/react-components';
import { FilterRegular } from '@fluentui/react-icons';
import { useState, type ReactNode } from 'react';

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
  // Reset open state so the popover does not reopen when becoming narrow again.
  if (open && (hidden || !narrow)) setOpen(false);

  if (hidden) return null;
  if (!narrow) return <>{children}</>;
  return (
    <Popover open={open} onOpenChange={(_, d) => setOpen(d.open)} positioning="below-end" trapFocus>
      <PopoverTrigger disableButtonEnhancement>
        <Button
          className="ws-fbtn"
          icon={<FilterRegular />}
          aria-label={count === 0 ? 'Filters' : `Filters, ${count} active`}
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
