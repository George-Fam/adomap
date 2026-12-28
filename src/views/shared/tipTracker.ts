import { isMoveKey } from './boardKeys';

const DELAY_MS = 250;
const QUIET_KEYS = new Set(['Tab', 'Shift', 'Control', 'Alt', 'Meta']);

export interface TipTracker {
  close(): void;
  check(): void;
  stop(): void;
}

export function trackTips(
  board: HTMLElement,
  doc: Document,
  win: Window,
  on: {
    tipTarget(t: EventTarget | null): HTMLElement | null;
    show(target: HTMLElement, pointerX: number | null): boolean;
    hide(): void;
  },
): TipTracker {
  let target: HTMLElement | null = null;
  let focused: HTMLElement | null = null;
  let pointerX: number | null = null;
  let shown = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let moved = false;
  const close = (): void => {
    clearTimeout(timer);
    if (shown) on.hide();
    shown = false;
  };
  const forget = (): void => {
    close();
    target = null;
  };
  const show = (): void => {
    if (target && on.show(target, pointerX)) shown = true;
    else close();
  };
  const aim = (next: HTMLElement | null, x: number | null): void => {
    target = next;
    pointerX = x;
    clearTimeout(timer);
    if (next && shown) show();
    else timer = setTimeout(next ? show : close, DELAY_MS);
  };
  const point = (next: HTMLElement | null, x: number | null): void => {
    if (next !== target) aim(next, x);
  };
  const focus = (next: HTMLElement | null): void => {
    if (!next || next === focused) return;
    focused = next;
    if (!shown || next !== target) aim(next, null);
  };

  const listening = new AbortController();
  const { signal } = listening;
  const listen = <K extends keyof HTMLElementEventMap>(
    type: K,
    run: (e: HTMLElementEventMap[K]) => void,
    capture = false,
  ): void => board.addEventListener(type, run, { signal, capture, passive: true });
  listen('pointerover', (e) => {
    if (e.pointerType !== 'touch' && e.buttons === 0) point(on.tipTarget(e.target), e.clientX);
  });
  listen('pointermove', (e) => {
    if (!shown && pointerX !== null) pointerX = e.clientX;
  });
  listen('pointerleave', () => point(null, null));
  listen('pointerdown', close, true);
  listen('wheel', forget);
  listen('scroll', () => {
    // Focusing a card can scroll it into view. That scroll must not cancel a waiting keyboard
    // tooltip, while a pointer tooltip closes on any scroll.
    if (shown || pointerX !== null) forget();
  });
  listen('focusin', (e) => {
    // Only Tab and the keys that move between cards show the tooltip on focus. Focus returning
    // to a card when the side panel closes must not open it.
    if (moved) focus(on.tipTarget(e.target));
  });
  listen('focusout', () => {
    forget();
    focused = null;
  });
  listen('keydown', (e) => {
    if (!QUIET_KEYS.has(e.key)) close();
  });
  doc.addEventListener(
    'keydown',
    (e) => {
      moved = e.key === 'Tab' || isMoveKey(e.key);
      // Focus can sit outside the board while a hover waits for its delay, so the board
      // misses Escape. Once open, Fluent closes the tooltip and marks the key as used, so
      // the same Escape does not also close the side panel.
      if (e.key === 'Escape' && !shown) close();
    },
    { signal, capture: true },
  );
  // Fluent keyboard handling (tabster) can move focus while Tab keydown is still in flight,
  // so focusin beats `moved` and the tooltip would not show; on keyup focus is final.
  doc.addEventListener(
    'keyup',
    (e) => {
      const t = e.key === 'Tab' ? on.tipTarget(doc.activeElement) : null;
      if (t && board.contains(t)) focus(t);
    },
    { signal },
  );
  doc.addEventListener('pointerdown', () => (moved = false), { signal, capture: true });
  win.addEventListener('resize', forget, { signal });
  return {
    close,
    // A filter can hide the card while its tooltip is open; check after each render.
    check: () => {
      if (shown && target?.offsetParent == null) forget();
    },
    stop: () => {
      forget();
      listening.abort();
    },
  };
}
