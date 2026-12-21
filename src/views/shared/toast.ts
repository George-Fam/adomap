import type { ToastIntent } from '@fluentui/react-components';

type Notify = (text: string, intent: ToastIntent) => void;

let sink: Notify | null = null;

export function notify(text: string, intent: ToastIntent = 'success'): void {
  sink?.(text, intent);
}

export function setToastSink(next: Notify | null): void {
  sink = next;
}
