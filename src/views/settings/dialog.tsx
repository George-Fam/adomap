import { dialogSurfaceClassNames, type DialogOpenChangeData } from '@fluentui/react-components';
import { useEffect, type ReactNode } from 'react';
import { mountInApp } from '../app/outlet';

/** A dialog opened by `openDialog`, until it is unmounted. */
interface Opened {
  kind: string;
  /** The element focused before it opened. */
  back: HTMLElement | null;
  /** The dialog, closing, it was opened from: where the focus goes when `back` went with it. */
  from: Opened | undefined;
  /** Closed by its `close`, not only unmounted for a moment (StrictMode). */
  closed: boolean;
}

const opened: Opened[] = [];

/** Where the focus goes back to when `d` closes: the first of its chain still in the page. */
function returnTarget(d: Opened | undefined): HTMLElement | null {
  for (let at = d; at; at = at.from) if (at.back?.isConnected) return at.back;
  return null;
}

/**
 * Opens a Fluent dialog from imperative code (`openSettings`, `openProjects`, `openProfile`):
 * `render` gets the `close` that unmounts it. The focus goes back to the element focused before.
 * A dialog of the same `kind` already open is not opened again.
 */
export function openDialog(kind: string, render: (close: () => void) => ReactNode): void {
  if (opened.some((d) => d.kind === kind && !d.closed)) return;
  const back = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  // Opened from a dialog that is closing (Settings, then Profile): its trigger is where the focus goes back.
  let from: Opened | undefined;
  if (back?.closest(`.${dialogSurfaceClassNames.root}`))
    for (let i = opened.length - 1; i >= 0 && !from; i--) if (opened[i]?.closed) from = opened[i];
  const me: Opened = { kind, back, from, closed: false };
  opened.push(me);
  const slot = mountInApp(
    <FocusReturn dialog={me}>
      {render(() => {
        me.closed = true;
        slot.remove();
      })}
    </FocusReturn>,
  );
}

function FocusReturn({ dialog, children }: { dialog: Opened; children: ReactNode }) {
  useEffect(
    () => () => {
      // StrictMode unmounts and mounts again once: the dialog is still open then.
      if (!dialog.closed) return;
      opened.splice(opened.indexOf(dialog), 1);
      returnTarget(dialog)?.focus();
    },
    [dialog],
  );
  return children;
}

/**
 * Whether a Fluent dialog's open change closes it: Escape does, unless `required`. A click on
 * the backdrop does not, as with the native dialogs before (an edited form is not lost to it).
 */
export function closesOn(data: DialogOpenChangeData, required = false): boolean {
  return !data.open && data.type === 'escapeKeyDown' && !required;
}
