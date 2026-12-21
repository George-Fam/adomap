import type { ToastIntent } from '@fluentui/react-components';

type Notify = (text: string, intent: ToastIntent) => void;

let sink: Notify | null = null;

/**
 * Shows `text` as a short toast ("Copied.") in the shell's one `Toaster`. Does nothing on a page
 * without it (a dashboard widget) or before it is mounted.
 */
export function notify(text: string, intent: ToastIntent = 'success'): void {
  sink?.(text, intent);
}

/** Where `notify` sends its toasts: the shell's `Toaster` while it is mounted. */
export function setToastSink(next: Notify | null): void {
  sink = next;
}
