import { dialogSurfaceClassNames, type DialogOpenChangeData } from '@fluentui/react-components';
import { useEffect, type ReactNode } from 'react';
import { mountInApp } from '../app/outlet';

interface Opened {
  kind: string;
  back: HTMLElement | null;
  from: Opened | undefined;
  closed: boolean;
}

const opened: Opened[] = [];

function returnTarget(d: Opened | undefined): HTMLElement | null {
  for (let at = d; at; at = at.from) if (at.back?.isConnected) return at.back;
  return null;
}

export const isOpen = (kind: string): boolean => opened.some((d) => d.kind === kind && !d.closed);

export function openDialog(kind: string, render: (close: () => void) => ReactNode): void {
  if (isOpen(kind)) return;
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

// Backdrop clicks do not close dialogs so an edited form is not lost.
export function closesOn(data: DialogOpenChangeData, required = false): boolean {
  return !data.open && data.type === 'escapeKeyDown' && !required;
}
