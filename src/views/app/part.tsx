import { Button, MessageBar, MessageBarActions, MessageBarBody } from '@fluentui/react-components';
import { useLayoutEffect, useSyncExternalStore } from 'react';

interface PartState<T> {
  value?: T;
  failed?: boolean;
  retrying?: boolean;
}

export interface Part<T> {
  get(): PartState<T>;
  subscribe(listener: () => void): () => void;
  load(): Promise<void>;
  retry(): void;
  untouched(): boolean;
}

export function createPart<T>(fetchPart: () => Promise<T>): Part<T> {
  let state: PartState<T> = {};
  let pending: Promise<void> | null = null;
  const listeners = new Set<() => void>();

  function set(next: PartState<T>): void {
    state = next;
    for (const l of [...listeners]) l();
  }

  function run(): Promise<void> {
    pending ??= fetchPart().then(
      (value) => set({ value }),
      () => {
        pending = null;
        set({ failed: true });
      },
    );
    return pending;
  }

  return {
    get: () => state,
    subscribe(l) {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    // Never rejects; failures stay in state so the next call fetches again.
    load() {
      if (state.failed) set({});
      return run();
    },
    // Keep the error mounted while retrying so keyboard focus is not lost.
    retry() {
      if (state.failed && !pending) set({ failed: true, retrying: true });
      void run();
    },
    untouched: () => pending === null && !state.failed,
  };
}

// Avoids React.lazy: after a Suspense fallback, React holds the reveal for up to 300 ms, slowing start-up.
export function usePart<T>(part: Part<T>, wanted = true): PartState<T> {
  useLayoutEffect(() => {
    if (wanted) void part.load();
  }, [part, wanted]);
  return useSyncExternalStore(part.subscribe, part.get);
}

// Fallback for WebKit, which lacks requestIdleCallback.
function idle(): Promise<void> {
  return new Promise((done) => {
    if (typeof requestIdleCallback === 'function') requestIdleCallback(() => done(), { timeout: 2000 });
    else setTimeout(done, 200);
  });
}

let idleStarted = false;

// Background preloading skips failed parts; only opening them or clicking Retry fetches again.
export async function loadWhenIdle(parts: ReadonlyArray<Part<unknown>>): Promise<void> {
  if (idleStarted) return;
  idleStarted = true;
  for (const part of parts) {
    await idle();
    if (part.untouched()) await part.load();
  }
}

export function LoadFailed({ part, onRetry }: { part: Part<unknown>; onRetry?: () => void }) {
  const { retrying = false } = usePart(part, false);
  return (
    <MessageBar intent="error" politeness="assertive">
      <MessageBarBody>
        Could not load this part of the page. Check your connection and try again, or reload the page if adomap was
        updated.
      </MessageBarBody>
      <MessageBarActions>
        <Button
          disabledFocusable={retrying}
          onClick={() => {
            onRetry?.();
            part.retry();
          }}
        >
          Retry
        </Button>
      </MessageBarActions>
    </MessageBar>
  );
}
